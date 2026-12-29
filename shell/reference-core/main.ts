// Reference core: the behavior the Rattle core must match (docs/core-protocol.md).
// It is a test oracle and a stand-in until the Rattle core runs. Keep it simple and close to the spec.
// Usage: node main.ts --data <dir> --models <models.json>
import { appendFileSync, existsSync, mkdirSync, readFileSync, truncateSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { LineReader, MAX_LINE, decodeUtf8, encodeLine, parseJson } from "../src/jsonl.ts";
import { MAX_RAW_CHUNK, PROTOCOL_VERSION } from "../src/protocol.ts";
import { categorize } from "./router.ts";

// price: micro-USD per 1,000,000 tokens (absent = free). See core/budget.
type Price = { input: number; output: number };
type Model = { id: string; label: string; endpoint: string; provider_model: string; tags: string[]; context_window: number; enabled: boolean; price?: Price };
type Msg = { role: "user" | "assistant"; text: string; model?: string; primary?: boolean; partial?: boolean };
type Conv = { conv: string; title: string; seq: number; messages: Msg[]; deleted: boolean };
type Req = {
  req: string; id: string; model: string; primary: boolean; status: number; finished: boolean;
  // SSE runs on latin1 strings: one char per byte, so .length is the byte count as in core/sse.
  // Each event is UTF-8 decoded on dispatch; an invalid one is skipped, like an unparsable one.
  buf: string; data: string[]; dataSize: number; text: string; textBytes: number; errBody: string;
  sent: boolean; ended: boolean; // http_request went out; the shell reported end or failure
  price?: Price; hold: number; // micro-USD reserved for this request
  usage: { input_tokens: number; output_tokens: number };
};

const MAX_OUTPUT_TOKENS = 2048;
const MAX_ERR_BODY = 64 * 1024;
// Same limits as core/sse: an SSE line over 64 KiB or an event over 1 MiB ends that model with response_too_large.
const MAX_SSE_LINE = 64 * 1024;
const MAX_SSE_EVENT = 1024 * 1024;
const MAX_RESPONSE_TEXT = 4 * 1024 * 1024;
// Results must fit one protocol line (1 MiB) with room for the envelope.
const RESULT_BUDGET = 900 * 1024;
const SYSTEM = "You are a helpful assistant. Answer in the user's language.";

const args = process.argv.slice(2);
const arg = (name: string) => { const i = args.indexOf(name); if (i < 0 || !args[i + 1]) throw new Error(`missing ${name}`); return args[i + 1]; };
const dataDir = arg("--data");
const config = JSON.parse(readFileSync(arg("--models"), "utf8"));
const models: Model[] = config.models.filter((m: Model) => m.enabled);
const MAX_PRICE = 1_000_000_000;
const micro = (n: unknown, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(n) && (n as number) >= 0 && (n as number) <= max;
for (const m of models) {
  if (m.price !== undefined && !(micro(m.price?.input, MAX_PRICE) && micro(m.price?.output, MAX_PRICE))) throw new Error(`bad price for ${m.id}`);
}
// Total micro-USD this data folder may spend. Absent: no cap.
const spendLimit: number | null = config.spend_limit ?? null;
if (spendLimit !== null && !micro(spendLimit)) throw new Error("bad spend_limit");
// Under a cap, a forgotten price must not make a paid model look free.
for (const m of models) if (spendLimit !== null && m.endpoint !== "ollama" && !m.price) throw new Error(`no price for ${m.id}`);
mkdirSync(dataDir, { recursive: true });
const logPath = resolve(dataDir, "reference-log.jsonl");

// ---- store: append-only log, replayed at start ----
const convs = new Map<string, Conv>();
let convCounter = 0;
let seq = 0;
let spent = 0; // settled micro-USD
let held = 0; // open holds of live requests
const openHolds = new Map<string, number>(); // holds read from the log without a settle
function apply(r: any) {
  if (r.k === "conv") { convs.set(r.conv, { conv: r.conv, title: r.title, seq: ++seq, messages: [], deleted: false }); convCounter = Math.max(convCounter, Number(r.conv.slice(1)) || 0); }
  else if (r.k === "msg") { const c = convs.get(r.conv); if (c) { c.messages.push(r.msg); c.seq = ++seq; } }
  else if (r.k === "del") { const c = convs.get(r.conv); if (c) c.deleted = true; }
  else if (r.k === "hold" && micro(r.micro)) openHolds.set(r.req, r.micro);
  else if (r.k === "settle" && micro(r.micro)) { openHolds.delete(r.req); spent += r.micro; }
}
function saveTail(tail: Buffer) {
  const dir = resolve(dataDir, "log-tails");
  mkdirSync(dir, { recursive: true });
  for (let n = 0; ; n++) {
    try {
      writeFileSync(resolve(dir, "reference-log.jsonl." + n), tail, { flag: "wx", flush: true });
      return;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    }
  }
}
if (existsSync(logPath)) {
  const raw = readFileSync(logPath);
  const end = raw.lastIndexOf(10) + 1;
  // Only the unterminated tail can be an interrupted write. A bad line before it is damage: stop, change nothing.
  raw.toString("utf8", 0, end).split("\n").forEach((line, i) => {
    if (!line) return;
    try { apply(JSON.parse(line)); } catch { throw new Error(`${logPath} is damaged at line ${i + 1}`); }
  });
  if (end < raw.length) {
    saveTail(raw.subarray(end));
    truncateSync(logPath, end);
    console.error("[core] cut an unfinished record off the log; the original bytes are in log-tails");
  }
}
// The Rattle core keeps its own log here (core/store frames). Its spending counts toward the same cap,
// and a hold without a settle counts in full. Fails closed on anything but whole frames.
function otherSpending(): number {
  const path = resolve(dataDir, "log.bin");
  if (!existsSync(path)) return 0;
  const log = readFileSync(path);
  const open = new Map<string, number>();
  let total = 0;
  for (let pos = 0; pos < log.length;) {
    const headerLen = log.length - pos >= 12 ? log.readUInt32LE(pos) : Infinity;
    const sum = pos + 8 + headerLen + (headerLen === Infinity ? 0 : log.readUInt32LE(pos + 4));
    if (sum + 4 > log.length || adler32(log.subarray(pos, sum)) !== log.readUInt32LE(sum)) {
      throw new Error(`${path} is damaged or unfinished at byte ${pos}; start the Rattle core once to recover it`);
    }
    const r = JSON.parse(log.toString("utf8", pos + 8, pos + 8 + headerLen));
    if (typeof r.hold === "string") open.set(r.hold, r.micro);
    if (typeof r.settle === "string") { open.delete(r.settle); total += r.micro; }
    pos = sum + 4;
  }
  for (const m of open.values()) total += m;
  if (!micro(total)) throw new Error(`${path} has a bad amount`);
  return total;
}
function adler32(bytes: Buffer): number {
  let a = 1, b = 0;
  for (const x of bytes) { a = (a + x) % 65521; b = (b + a) % 65521; }
  return b * 65536 + a;
}
if (spendLimit !== null) spent += otherSpending();
function record(r: object) { appendFileSync(logPath, JSON.stringify(r) + "\n"); apply(r); }
// A request still open when the core stopped may have been billed: charge its whole hold.
for (const [req, m] of [...openHolds]) record({ k: "settle", req, micro: m });

// ---- budget (same rules as core/budget) ----
function quote(input: number, output: number, price?: Price): number {
  if (!price) return 0;
  const cap = (n: number) => BigInt(Math.max(0, Math.min(n, 0xffffffff)));
  const total = cap(input) * BigInt(price.input) + cap(output) * BigInt(price.output);
  return Number((total + 999_999n) / 1_000_000n);
}
// A free request always runs, even after an overrun.
const reserve = (cost: number) => spendLimit === null || cost === 0 || (spent + held <= spendLimit && cost <= spendLimit - spent - held);

// ---- output ----
function out(m: object) {
  let line: string;
  try { line = encodeLine(m); } catch {
    // Oversized message: answer with a small error instead of dying.
    const id = (m as any).id;
    line = encodeLine({ t: "error", ...(typeof id === "string" ? { id } : {}), code: "message_too_large", message: "reply exceeds line limit" });
  }
  process.stdout.write(line);
}
// Keeps items from the front of list while their JSON fits the budget.
function fit<T>(list: T[]): { items: T[]; truncated: boolean } {
  let used = 0;
  const items: T[] = [];
  for (const x of list) {
    used += Buffer.byteLength(JSON.stringify(x)) + 1;
    if (used > RESULT_BUDGET) return { items, truncated: true };
    items.push(x);
  }
  return { items, truncated: false };
}
function err(code: string, message: string, extra: object = {}) { out({ t: "error", ...extra, code, message }); }

// ---- router ----
function choose(category: string): Model | undefined {
  return models.find(m => m.tags.includes(category)) ?? models.find(m => m.tags.includes("chat")) ?? models[0];
}

// ---- context budget ----
const tokens = (s: string) => Math.ceil(Buffer.byteLength(s) / 3);
// One answer per user message: in compare mode a whole answer beats an interrupted one, then the primary wins.
const rank = (m: Msg) => (m.partial ? 0 : 2) + (m.primary ? 1 : 0);
function turns(messages: Msg[]): Msg[] {
  const kept: Msg[] = [];
  for (const m of messages) {
    const last = kept.at(-1);
    if (m.role !== "assistant" || last?.role !== "assistant") kept.push(m);
    else if (rank(m) > rank(last)) kept[kept.length - 1] = m;
  }
  return kept;
}
function context(c: Conv, latest: string, model: Model): { role: string; content: string }[] | null {
  let room = model.context_window - tokens(SYSTEM) - tokens(latest) - MAX_OUTPUT_TOKENS;
  if (room < 0) return null;
  const history = turns(c.messages);
  const kept: Msg[] = [];
  for (let i = history.length - 1; i >= 0; i--) {
    const cost = tokens(history[i].text);
    if (cost > room) break;
    room -= cost;
    kept.unshift(history[i]);
  }
  return [{ role: "system", content: SYSTEM }, ...kept.map(m => ({ role: m.role, content: m.text })), { role: "user", content: latest }];
}

// ---- session ----
const reqs = new Map<string, Req>();
const chats = new Map<string, { conv: string; reqs: string[] }>();
let reqCounter = 0;

function finish(r: Req, how: "done" | "error", code = "", message = "") {
  if (r.finished) return;
  r.finished = true;
  // Charge fails closed: nothing only when the provider answered with a non-200 status; the quoted
  // usage when done with usage; else (no usage, cancel, http_fail, stream error) the whole hold.
  const refused = r.status !== 0 && r.status !== 200;
  const usage = r.usage.input_tokens > 0 || r.usage.output_tokens > 0;
  const charge = refused ? 0 : how === "done" && usage ? quote(r.usage.input_tokens, r.usage.output_tokens, r.price) : r.hold;
  held -= r.hold;
  if (r.hold > 0 || charge > 0) record({ k: "settle", req: r.req, micro: charge });
  // Every early end (limit, stream error, cancel) stops the transfer too, not just the parsing.
  if (how === "error" && r.sent && !r.ended) out({ t: "http_abort", req: r.req });
  const chat = chats.get(r.id);
  if (chat && r.text) {
    record({ k: "msg", conv: chat.conv, msg: { role: "assistant", text: r.text, model: r.model, primary: r.primary, ...(how === "error" ? { partial: true } : {}) } });
  }
  if (how === "done") out({ t: "done", id: r.id, model: r.model, usage: r.usage });
  else err(code, message, { id: r.id, model: r.model });
  if (chat && chat.reqs.every(q => reqs.get(q)!.finished)) {
    for (const q of chat.reqs) reqs.delete(q);
    chats.delete(r.id);
  }
}

function onChat(m: any) {
  const { id, text } = m;
  if (typeof id !== "string" || typeof text !== "string" || !text || !Array.isArray(m.models) || m.models.length < 1 || m.models.length > 3) {
    return err("bad_message", "chat needs id, text, models", typeof id === "string" ? { id } : {});
  }
  if (!m.models.every((x: unknown) => typeof x === "string" && x) || new Set(m.models).size !== m.models.length ||
      (m.models.length > 1 && m.models.includes("auto"))) return err("bad_message", "models must be distinct ids, or auto alone", { id });
  if (chats.has(id)) return err("duplicate_id", "id in use", { id });
  let conv: Conv | undefined;
  if (m.conv == null) {
    const name = `c${++convCounter}`;
    record({ k: "conv", conv: name, title: [...text].slice(0, 40).join("") }); // 40 code points, never half a pair
    conv = convs.get(name)!;
  } else {
    conv = convs.get(m.conv);
    if (!conv || conv.deleted) return err("not_found", "no such conversation", { id });
  }
  out({ t: "accepted", id, conv: conv.conv });

  let picked: Model[];
  if (m.models.length === 1 && m.models[0] === "auto") {
    const category = categorize(text);
    const model = choose(category);
    if (!model) return err("no_model", "no enabled model", { id });
    out({ t: "route", id, model: model.id, category });
    picked = [model];
  } else {
    picked = [];
    for (const name of m.models) {
      const model = models.find(x => x.id === name);
      if (!model) err("unknown_model", `unknown model ${name}`, { id, model: String(name) });
      else picked.push(model);
    }
  }
  const history = conv.messages.slice();
  record({ k: "msg", conv: conv.conv, msg: { role: "user", text } });
  const chat = { conv: conv.conv, reqs: [] as string[] };
  chats.set(id, chat);
  // Register every request before sending any, so an early failure cannot close the chat.
  const planned = picked.map((model, i) => {
    const req = `r${++reqCounter}`;
    const r: Req = { req, id, model: model.id, primary: i === 0, status: 0, finished: false,
      buf: "", data: [], dataSize: 0, text: "", textBytes: 0, errBody: "", sent: false, ended: false, usage: { input_tokens: 0, output_tokens: 0 },
      price: model.price, hold: 0 };
    reqs.set(req, r);
    chat.reqs.push(req);
    return { model, r };
  });
  planned.forEach(({ model, r }) => {
    const req = r.req;
    const messages = context({ ...conv!, messages: history }, text, model);
    if (!messages) return finish(r, "error", "context_too_long", "message does not fit the model context");
    const body = { model: model.provider_model, messages, stream: true, max_tokens: MAX_OUTPUT_TOKENS, stream_options: { include_usage: true } };
    const bytes = Buffer.from(JSON.stringify(body));
    // core/json rejects oversized bodies during serialization, before any hold.
    if (bytes.length > MAX_LINE) return finish(r, "error", "message_too_large", "request exceeds JSON limit");
    // Reserve one input token per JSON byte. Provider-added tokens can still exceed this hold.
    const cost = quote(bytes.length, MAX_OUTPUT_TOKENS, model.price);
    if (!reserve(cost)) return finish(r, "error", "budget_exceeded", "spending limit reached");
    r.hold = cost;
    held += cost;
    if (cost > 0) record({ k: "hold", req, micro: cost });
    const request = { t: "http_request", req, endpoint: model.endpoint, method: "POST", path: model.endpoint === "ollama" ? "/v1/chat/completions" : "/api/v1/chat/completions",
      headers: [["content-type", "application/json"], ["accept", "text/event-stream"]], body_b64: bytes.toString("base64") };
    // Too large for one line: end this model instead of leaving it open. Nothing was sent, so release the hold.
    try { encodeLine(request); } catch { held -= r.hold; if (r.hold > 0) record({ k: "settle", req, micro: 0 }); r.hold = 0; return finish(r, "error", "message_too_large", "request exceeds line limit"); }
    r.sent = true;
    out(request);
  });
  if (chat.reqs.length === 0) chats.delete(id);
}

// SSE: lines end with \n (optionally \r\n); a blank line dispatches the event's data lines.
// Linear in the input: scan by index and copy the unfinished tail once; event size is a running count.
function sseFeed(r: Req, text: string) {
  if (r.finished) return;
  const buf = r.buf + text;
  let start = 0;
  let nl: number;
  while ((nl = buf.indexOf("\n", start)) >= 0) {
    let line = buf.slice(start, nl);
    start = nl + 1;
    if (line.length > MAX_SSE_LINE) { finish(r, "error", "response_too_large", "line exceeds 64 KiB"); return; }
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (line === "") { sseDispatch(r); }
    else if (line.startsWith("data:")) {
      const value = line.slice(line[5] === " " ? 6 : 5);
      r.dataSize += value.length + (r.data.length > 0 ? 1 : 0); // LF joins values, as core/sse
      if (r.dataSize > MAX_SSE_EVENT) { finish(r, "error", "response_too_large", "event exceeds 1 MiB"); return; }
      r.data.push(value);
    }
    if (r.finished) return;
  }
  r.buf = buf.slice(start);
  if (r.buf.length > MAX_SSE_LINE) finish(r, "error", "response_too_large", "line exceeds 64 KiB");
}
function sseDispatch(r: Req) {
  if (r.data.length === 0) return;
  const data = decodeUtf8(Buffer.from(r.data.join("\n"), "latin1"));
  r.data = [];
  r.dataSize = 0;
  if (data === null || data === "[DONE]") return;
  let ev: any;
  try { ev = parseJson(data); } catch { return; }
  if (ev?.error) { finish(r, "error", "provider_error", String(ev.error.message ?? "provider error").slice(0, 500)); return; }
  const piece = ev?.choices?.[0]?.delta?.content;
  if (typeof piece === "string" && piece) {
    const pieceBytes = Buffer.byteLength(piece);
    if (r.textBytes + pieceBytes > MAX_RESPONSE_TEXT) { finish(r, "error", "response_too_large", "answer exceeds 4 MiB"); return; }
    r.text += piece;
    r.textBytes += pieceBytes;
    out({ t: "delta", id: r.id, model: r.model, text: piece });
  }
  const u = ev?.usage;
  if (u && micro(u.prompt_tokens) && micro(u.completion_tokens)) { // non-negative safe integers, as core/provider
    r.usage = { input_tokens: u.prompt_tokens, output_tokens: u.completion_tokens };
  }
}

function onHttp(m: any) {
  const r = typeof m.req === "string" ? reqs.get(m.req) : undefined;
  if (!r || r.finished) return; // unknown or already finished: no state change
  if (m.t === "http_head") { r.status = Number(m.status) || 0; return; }
  if (m.t === "http_chunk") {
    if (typeof m.b64 !== "string") return finish(r, "error", "bad_message", "http_chunk needs b64");
    if (r.status === 200) {
      // Same order as core/provider: encoded length, strict base64 (canonical round trip), decoded size.
      if (m.b64.length > Math.ceil(MAX_RAW_CHUNK / 3) * 4) return finish(r, "error", "response_too_large", "chunk exceeds 512 KiB");
      const bytes = Buffer.from(m.b64, "base64");
      if (bytes.toString("base64") !== m.b64) return finish(r, "error", "bad_message", "b64 is not standard base64");
      if (bytes.length > MAX_RAW_CHUNK) return finish(r, "error", "response_too_large", "chunk exceeds 512 KiB");
      return sseFeed(r, bytes.toString("latin1"));
    }
    const bytes = Buffer.from(m.b64, "base64");
    if (r.errBody.length < MAX_ERR_BODY) r.errBody += bytes.toString("utf8").slice(0, MAX_ERR_BODY - r.errBody.length);
    return;
  }
  if (m.t === "http_end") {
    r.ended = true;
    if (r.status !== 200) return finish(r, "error", `provider_http_${r.status}`, r.errBody.slice(0, 500));
    sseFeed(r, "\n\n");
    return finish(r, "done");
  }
  if (m.t === "http_fail") r.ended = true;
  if (m.t === "http_fail") return finish(r, "error", "provider_unreachable", String(m.reason ?? "failed"));
}

function onCancel(m: any) {
  const chat = typeof m.id === "string" ? chats.get(m.id) : undefined;
  if (!chat) return;
  for (const q of chat.reqs) {
    const r = reqs.get(q)!;
    if (r.finished) continue;
    finish(r, "error", "cancelled", "cancelled by user"); // finish sends the http_abort
  }
}

function onQuery(m: any) {
  if (typeof m.id !== "string") return err("bad_message", "id required");
  const id = m.id;
  if (m.t === "list_models") return out({ t: "result", id, data: { models: models.map(({ id, label, tags }) => ({ id, label, tags })) } });
  if (m.t === "list_conversations") {
    const list = [...convs.values()].filter(c => !c.deleted).sort((a, b) => b.seq - a.seq).map(c => ({ conv: c.conv, title: c.title }));
    const { items, truncated } = fit(list);
    return out({ t: "result", id, data: { conversations: items, truncated } });
  }
  const c = typeof m.conv === "string" ? convs.get(m.conv) : undefined;
  if (!c || c.deleted) return err("not_found", "no such conversation", { id });
  if (m.t === "get_conversation") {
    // Newest messages win when the whole conversation does not fit one line.
    const { items, truncated } = fit(c.messages.slice().reverse());
    return out({ t: "result", id, data: { conv: c.conv, title: c.title, messages: items.reverse(), truncated } });
  }
  record({ k: "del", conv: c.conv });
  out({ t: "result", id, data: { deleted: c.conv } });
}

function handle(line: string) {
  let m: any;
  try { m = parseJson(line); } catch { return err("bad_json", "line is not JSON"); }
  if (!m || typeof m !== "object" || typeof m.t !== "string") return err("bad_message", "missing t");
  switch (m.t) {
    case "hello": return out({ t: "ready", version: PROTOCOL_VERSION, models: models.map(({ id, label, tags }) => ({ id, label, tags })) });
    case "chat": return onChat(m);
    case "cancel": return onCancel(m);
    case "http_head": case "http_chunk": case "http_end": case "http_fail": return onHttp(m);
    case "list_models": case "list_conversations": case "get_conversation": case "delete_conversation": return onQuery(m);
    default: return err("unknown_type", `unknown type ${m.t}`);
  }
}

const reader = new LineReader();
process.stdin.on("data", (chunk: Buffer) => {
  for (const f of reader.push(chunk)) {
    if ("overflow" in f) err("line_too_long", "line exceeds 1 MiB");
    else if (f.line === null) err("bad_json", "line is not UTF-8");
    else if (f.line.trim()) handle(f.line);
  }
});
process.stdin.on("end", () => process.exit(0));
