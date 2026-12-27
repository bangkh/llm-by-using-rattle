// Reference core: the behavior the Rattle core must match (docs/core-protocol.md).
// It is a test oracle and a stand-in until the Rattle core runs. Keep it simple and close to the spec.
// Usage: node main.ts --data <dir> --models <models.json>
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { LineReader, decodeUtf8, encodeLine, parseJson } from "../src/jsonl.ts";
import { MAX_RAW_CHUNK, PROTOCOL_VERSION } from "../src/protocol.ts";

type Model = { id: string; label: string; endpoint: string; provider_model: string; tags: string[]; context_window: number; enabled: boolean };
type Msg = { role: "user" | "assistant"; text: string; model?: string; primary?: boolean; partial?: boolean };
type Conv = { conv: string; title: string; seq: number; messages: Msg[]; deleted: boolean };
type Req = {
  req: string; id: string; model: string; primary: boolean; status: number; finished: boolean;
  // SSE runs on latin1 strings: one char per byte, so .length is the byte count as in core/sse.
  // Each event is UTF-8 decoded on dispatch; an invalid one is skipped, like an unparsable one.
  buf: string; data: string[]; dataSize: number; text: string; textBytes: number; errBody: string;
  sent: boolean; ended: boolean; // http_request went out; the shell reported end or failure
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
const models: Model[] = JSON.parse(readFileSync(arg("--models"), "utf8")).models.filter((m: Model) => m.enabled);
mkdirSync(dataDir, { recursive: true });
const logPath = resolve(dataDir, "reference-log.jsonl");

// ---- store: append-only log, replayed at start ----
const convs = new Map<string, Conv>();
let convCounter = 0;
let seq = 0;
function apply(r: any) {
  if (r.k === "conv") { convs.set(r.conv, { conv: r.conv, title: r.title, seq: ++seq, messages: [], deleted: false }); convCounter = Math.max(convCounter, Number(r.conv.slice(1)) || 0); }
  else if (r.k === "msg") { const c = convs.get(r.conv); if (c) { c.messages.push(r.msg); c.seq = ++seq; } }
  else if (r.k === "del") { const c = convs.get(r.conv); if (c) c.deleted = true; }
}
if (existsSync(logPath)) {
  for (const line of readFileSync(logPath, "utf8").split("\n")) {
    if (!line) continue;
    try { apply(JSON.parse(line)); } catch { /* torn last record: skip */ }
  }
}
function record(r: object) { appendFileSync(logPath, JSON.stringify(r) + "\n"); apply(r); }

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
const RULES: [string, RegExp][] = [
  ["coding", /```|\b(function|class|def|import|error|exception|bug|stack ?trace|compile|regex|sql)\b|코드|함수|에러|오류|버그|컴파일|디버그|프로그래밍/i],
  ["writing", /작성|써 ?줘|글을|요약|번역|이메일|메일|문장|교정|보고서|자기소개/],
  ["analysis", /분석|비교|장단점|왜|원인|추론|계산|증명|전략/],
];
export function categorize(text: string) {
  for (const [cat, re] of RULES) if (re.test(text)) return cat;
  return "chat";
}
function choose(category: string): Model | undefined {
  return models.find(m => m.tags.includes(category)) ?? models.find(m => m.tags.includes("chat")) ?? models[0];
}

// ---- context budget ----
const tokens = (s: string) => Math.ceil(Buffer.byteLength(s) / 3);
function context(c: Conv, latest: string, model: Model): { role: string; content: string }[] | null {
  let room = model.context_window - tokens(SYSTEM) - tokens(latest) - MAX_OUTPUT_TOKENS;
  if (room < 0) return null;
  const history = c.messages.filter(m => m.role === "user" || m.primary);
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
      buf: "", data: [], dataSize: 0, text: "", textBytes: 0, errBody: "", sent: false, ended: false, usage: { input_tokens: 0, output_tokens: 0 } };
    reqs.set(req, r);
    chat.reqs.push(req);
    return { model, r };
  });
  planned.forEach(({ model, r }) => {
    const req = r.req;
    const messages = context({ ...conv!, messages: history }, text, model);
    if (!messages) return finish(r, "error", "context_too_long", "message does not fit the model context");
    const body = { model: model.provider_model, messages, stream: true, max_tokens: MAX_OUTPUT_TOKENS, stream_options: { include_usage: true } };
    r.sent = true;
    out({ t: "http_request", req, endpoint: model.endpoint, method: "POST", path: model.endpoint === "ollama" ? "/v1/chat/completions" : "/api/v1/chat/completions",
      headers: [["content-type", "application/json"], ["accept", "text/event-stream"]], body_b64: Buffer.from(JSON.stringify(body)).toString("base64") });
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
  if (u && Number.isSafeInteger(u.prompt_tokens) && Number.isSafeInteger(u.completion_tokens)) {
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
