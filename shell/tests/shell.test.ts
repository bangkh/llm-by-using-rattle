import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, request, type Server } from "node:http";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { AddressInfo } from "node:net";
import { LineReader, MAX_LINE, encodeLine, parseJson } from "../src/jsonl.ts";
import { check, overrideBase, perform, MAX_RESPONSE_BYTES, type Endpoints } from "../src/provider.ts";
import { safePath, createShellServer } from "../src/server.ts";
import { Core, MAX_FORCED_BYTES } from "../src/core.ts";
import { lockData } from "../src/lock.ts";
import { FIXTURES, coreCommand, tempData } from "./core-driver.ts";
import { categorize } from "../reference-core/router.ts";

const BASIC = readFileSync(resolve(FIXTURES, "sse/basic.sse"));

test("LineReader: any split gives the same lines", () => {
  const input = Buffer.from('{"a":1}\n\n{"b":"한글"}\n{"c":3}\npartial');
  const whole = new LineReader().push(input);
  for (let size = 1; size <= input.length; size++) {
    const r = new LineReader();
    const got = [];
    for (let i = 0; i < input.length; i += size) got.push(...r.push(input.subarray(i, i + size)));
    assert.deepEqual(got, whole, `size ${size}`);
  }
  assert.deepEqual(whole.map(f => ("line" in f ? f.line : null)), ['{"a":1}', "", '{"b":"한글"}', '{"c":3}']);
});

test("LineReader: overlong line is dropped up to the next newline only", () => {
  const r = new LineReader();
  const out = [...r.push(Buffer.alloc(MAX_LINE, 120)), ...r.push(Buffer.from("xx\nok\n"))];
  assert.deepEqual(out, [{ overflow: true }, { line: "ok" }]);
  assert.deepEqual(new LineReader().push(Buffer.concat([Buffer.alloc(MAX_LINE, 120), Buffer.from("\n")])), [{ line: "x".repeat(MAX_LINE) }]);
});

test("LineReader gives null for non-UTF-8; encodeLine allows MAX_LINE bytes before LF", () => {
  assert.deepEqual(new LineReader().push(Buffer.from([0xc3, 10, 0x61, 10])), [{ line: null }, { line: "a" }]);
  const fits = "x".repeat(MAX_LINE - 2); // JSON.stringify adds 2 quotes
  assert.equal(encodeLine(fits).length, MAX_LINE + 1);
  assert.throws(() => encodeLine(fits + "x"), RangeError);
  assert.throws(() => parseJson('"\\ud800"'), SyntaxError);
  assert.equal(parseJson('"\\ud83e\\udd80"'), "🦀");
  // A string cut inside a surrogate pair still encodes to a line the peer accepts.
  assert.deepEqual(parseJson(encodeLine({ t: "error", message: "🦀".slice(0, 1) })), { t: "error", message: "\ufffd" });
});

test("reference router agrees with fixtures/router.tsv (core/tests/state.rs reads it too)", () => {
  const rows = readFileSync(resolve(FIXTURES, "router.tsv"), "utf8").split("\n").filter(Boolean);
  assert.ok(rows.length >= 30);
  for (const row of rows) {
    const [text, want] = row.split("\t");
    assert.equal(categorize(text), want, JSON.stringify(text));
  }
});

test("safePath stays inside the web root", () => {
  const root = resolve("/srv/web");
  assert.equal(safePath(root, "/"), resolve(root, "index.html"));
  assert.equal(safePath(root, "/app.js"), resolve(root, "app.js"));
  for (const bad of ["/../secret", "/%2e%2e/secret", "/..%2fsecret", "/%2e%2e%5csecret", "/a/../../x", "/%00", "/%zz"]) {
    assert.equal(safePath(root, bad), null, bad);
  }
});

test("provider.check enforces the allow list", () => {
  const eps: Endpoints = { openrouter: { base: "https://x", paths: ["/api/v1/chat/completions"] } };
  const ok = { req: "r", endpoint: "openrouter", method: "POST", path: "/api/v1/chat/completions", headers: [["content-type", "application/json"]] as [string, string][], body_b64: "e30=" };
  assert.equal(check(ok, eps), null);
  assert.equal(check({ ...ok, endpoint: "evil" }, eps), "endpoint_not_allowed");
  assert.equal(check({ ...ok, endpoint: "__proto__" }, eps), "endpoint_not_allowed");
  assert.equal(check({ ...ok, path: "/api/v1/keys" }, eps), "path_not_allowed");
  assert.equal(check({ ...ok, method: "GET" }, eps), "method_not_allowed");
  assert.equal(check({ ...ok, headers: [["Authorization", "Bearer stolen"]] }, eps), "header_not_allowed");
  assert.equal(check({ ...ok, body_b64: "not base64!" }, eps), "bad_body");
});

test("overrideBase accepts only loopback http", () => {
  assert.equal(overrideBase(undefined), undefined);
  assert.equal(overrideBase(""), undefined);
  assert.equal(overrideBase("http://127.0.0.1:8090/x"), "http://127.0.0.1:8090");
  assert.equal(overrideBase("http://localhost:1"), "http://localhost:1");
  for (const bad of ["https://evil.example", "http://evil.example", "http://127.0.0.1.evil.example", "http://user:pw@127.0.0.1", "https://127.0.0.1", "nonsense"]) {
    assert.throws(() => overrideBase(bad), bad);
  }
});

test("a core that stops reading is restarted once response bytes pass the cap", async () => {
  // Fake core: says ready, then never reads stdin.
  const script = "process.stdout.write(JSON.stringify({t:'ready',version:'0.2',models:[]})+'\\n'); setInterval(()=>{},1e6)";
  const core = new Core(process.execPath, ["-e", script]);
  core.start();
  await new Promise(r => core.once("ready", r));
  const down = new Promise<string>(r => core.once("down", r));
  const chunk = { t: "http_chunk", req: "r1", b64: "A".repeat(900 * 1024) };
  let refused = false;
  for (let i = 0; i < Math.ceil(MAX_FORCED_BYTES / (900 * 1024)) + 5 && !refused; i++) refused = !core.send(chunk, true);
  assert.ok(refused, "send must refuse past the cap");
  assert.match(await down, /exit|signal/);
  core.stop();
});

test("a core that goes silent after a chat is restarted; cancel alone expects no answer", async () => {
  const script = "process.stdout.write(JSON.stringify({t:'ready',version:'0.2',models:[]})+'\\n'); process.stdin.resume()";
  const core = new Core(process.execPath, ["-e", script], 300);
  core.start();
  await new Promise(r => core.once("ready", r));
  let downs = 0;
  core.on("down", () => downs++);
  core.send({ t: "cancel" });
  await new Promise(r => setTimeout(r, 600));
  assert.equal(downs, 0);
  const down = new Promise(r => core.once("down", r));
  core.send({ t: "chat" });
  await down;
  await new Promise(r => core.once("ready", r));
  assert.equal(core.restarts, 1);
  core.stop();
});

test("one data folder takes one shell at a time", async () => {
  const { dir } = tempData();
  const lock = await lockData(dir);
  await assert.rejects(lockData(dir), /already uses/);
  (await lockData(tempData().dir)).close();
  await new Promise(r => lock.close(r));
  (await lockData(dir)).close();
});

test("shell stops reading a response past MAX_RESPONSE_BYTES", async () => {
  const block = Buffer.alloc(1024 * 1024, 120);
  const server = createServer((_req, res) => {
    res.writeHead(200);
    let sent = 0;
    const pump = () => { while (sent <= MAX_RESPONSE_BYTES + block.length) { sent += block.length; if (!res.write(block)) return res.once("drain", pump); } res.end(); };
    pump();
  });
  await new Promise<void>(r => server.listen(0, "127.0.0.1", () => r()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const msgs: any[] = [];
  await perform({ req: "r1", endpoint: "x", method: "POST", path: "/p", headers: [], body_b64: "" }, { x: { base, paths: ["/p"] } }, m => msgs.push(m), new AbortController().signal);
  server.close();
  assert.deepEqual(msgs.at(-1), { t: "http_fail", req: "r1", reason: "response_too_large" });
  const relayed = msgs.filter(m => m.t === "http_chunk").reduce((n, m) => n + Buffer.from(m.b64, "base64").length, 0);
  assert.ok(relayed <= MAX_RESPONSE_BYTES, `relayed ${relayed}`);
});

// ---- end to end: browser API -> shell -> reference core -> shell -> fake provider ----

type Seen = { auth?: string; body?: any; closed: Promise<unknown> };
function fakeProvider(seen: Seen[]): Promise<Server> {
  const server = createServer(async (req, res) => {
    const parts: Buffer[] = [];
    for await (const c of req) parts.push(c);
    const body = JSON.parse(Buffer.concat(parts).toString("utf8"));
    seen.push({ auth: req.headers.authorization, body, closed: new Promise(r => res.on("close", r)) });
    if (body.model === "fake/redirect") { res.writeHead(302, { location: "http://example.com/" }); res.end(); return; }
    if (body.model === "fake/500") { res.writeHead(500); res.end('{"error":"boom"}'); return; }
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (body.model === "fake/slow") { res.write(BASIC.subarray(0, 400)); return; } // never ends
    // Split mid-character on purpose.
    for (let i = 0; i < BASIC.length; i += 7) res.write(BASIC.subarray(i, i + 7));
    res.end();
  });
  return new Promise(r => server.listen(0, "127.0.0.1", () => r(server)));
}

async function stack() {
  const seen: Seen[] = [];
  const provider = await fakeProvider(seen);
  const base = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
  const data = tempData({
    models: ["ok", "redirect", "500", "slow"].map(n => ({
      id: n, label: n, endpoint: "openrouter", provider_model: `fake/${n}`, tags: n === "ok" ? ["chat"] : [], context_window: 32000, enabled: true,
    })),
  });
  const [cmd, args] = coreCommand();
  const core = new Core(cmd, [...args, "--data", data.dir, "--models", data.file]);
  core.start();
  await new Promise(r => core.once("ready", r));
  const endpoints: Endpoints = { openrouter: { base, paths: ["/api/v1/chat/completions"], key: "test-key" } };
  const real = createShellServer({ core, endpoints, webRoot: resolve(import.meta.dirname, "../../web") });
  await new Promise<void>(r => real.listen(0, "127.0.0.1", () => r()));
  const port = (real.address() as AddressInfo).port;
  const stop = () => { core.stop(); real.close(); provider.close(); };
  return { port, seen, stop, core };
}

function call(port: number, method: string, path: string, body?: object, headers: Record<string, string> = {}): Promise<{ status: number; text: string }> {
  return new Promise((res, rej) => {
    const data = body ? JSON.stringify(body) : undefined;
    const req = request({ host: "127.0.0.1", port, method, path, headers: { ...(data ? { "content-type": "application/json" } : {}), ...headers } }, r => {
      const parts: Buffer[] = [];
      r.on("data", c => parts.push(c));
      r.on("end", () => res({ status: r.statusCode!, text: Buffer.concat(parts).toString("utf8") }));
    });
    req.on("error", rej);
    req.end(data);
  });
}
const events = (sse: string) => sse.split("\n\n").filter(Boolean).map(e => JSON.parse(e.replace(/^data: /, "")));

test("e2e: chat streams through the shell, key goes only to the provider", async () => {
  const s = await stack();
  try {
    const r = await call(s.port, "POST", "/api/chat", { conv: null, models: ["ok"], text: "안녕" });
    assert.equal(r.status, 200);
    const ev = events(r.text);
    assert.equal(ev[0].t, "accepted");
    assert.equal(ev.filter(e => e.t === "delta").map(e => e.text).join(""), "안녕하세요, Rattle 🦀\n두 번째 줄");
    assert.equal(ev.at(-1).t, "done");
    assert.equal(s.seen[0].auth, "Bearer test-key");
    const list = JSON.parse((await call(s.port, "GET", "/api/conversations")).text);
    assert.equal(list.conversations[0].conv, ev[0].conv);
  } finally { s.stop(); }
});

test("e2e: auto mode, compare mode, provider failures", async () => {
  const s = await stack();
  try {
    const auto = events((await call(s.port, "POST", "/api/chat", { models: ["auto"], text: "hello" })).text);
    assert.equal(auto.find(e => e.t === "route").model, "ok");
    assert.equal(auto.at(-1).t, "done");

    const cmp = events((await call(s.port, "POST", "/api/chat", { models: ["ok", "redirect", "500"], text: "hi" })).text);
    assert.equal(cmp.filter(e => e.t === "done").length, 1);
    const errs = Object.fromEntries(cmp.filter(e => e.t === "error").map(e => [e.model, e.code]));
    assert.deepEqual(errs, { redirect: "provider_unreachable", "500": "provider_http_500" });
  } finally { s.stop(); }
});

test("e2e: client disconnect cancels the request at the core and provider", async () => {
  const s = await stack();
  try {
    await new Promise<void>((res, rej) => {
      const req = request({ host: "127.0.0.1", port: s.port, method: "POST", path: "/api/chat", headers: { "content-type": "application/json" } }, r => {
        r.on("data", c => { if (String(c).includes("\"delta\"")) { req.destroy(); res(); } });
      });
      req.on("error", () => {});
      req.end(JSON.stringify({ models: ["slow"], text: "hi" }));
      setTimeout(() => rej(new Error("no data")), 3000);
    });
    // The provider never ends this answer, so only a cancel that got all the way through closes it.
    await Promise.race([s.seen[0].closed, new Promise((_, rej) => setTimeout(() => rej(new Error("provider request still open")), 3000))]);
    const { conversations } = JSON.parse((await call(s.port, "GET", "/api/conversations")).text);
    const saved = JSON.parse((await call(s.port, "GET", `/api/conversations/${conversations[0].conv}`)).text);
    assert.equal(saved.messages.at(-1).partial, true, "the interrupted answer is marked");
    // After cancel the core must still serve requests.
    const r = await call(s.port, "POST", "/api/chat", { models: ["ok"], text: "again" });
    assert.equal(events(r.text).at(-1).t, "done");
  } finally { s.stop(); }
});

test("e2e: request guards", async () => {
  const s = await stack();
  try {
    assert.equal((await call(s.port, "GET", "/", undefined, { host: "evil.example:80" })).status, 421);
    assert.equal((await call(s.port, "POST", "/api/chat", { models: ["ok"], text: "x" }, { origin: "http://evil.example" })).status, 403);
    assert.equal((await call(s.port, "POST", "/api/chat", { models: ["auto", "ok"], text: "x" })).status, 400);
    assert.equal((await call(s.port, "POST", "/api/chat", { models: ["ok"], text: "" })).status, 400);
    assert.equal((await call(s.port, "POST", "/api/chat", { models: ["ok"], text: "x".repeat(70000) })).status, 400);
    const korean = await call(s.port, "POST", "/api/chat", { models: ["ok"], text: "가".repeat(32768) });
    assert.equal(korean.status, 200, "the limit counts characters, not bytes");
    assert.match((await call(s.port, "POST", "/api/chat", { models: ["ok"], text: "가".repeat(32769) })).text, /text_too_long/);
    assert.equal((await call(s.port, "POST", "/api/chat", { models: ["ok"], text: "x" }, { "content-type": "text/plain" })).status, 415);
    assert.equal((await call(s.port, "GET", "/../package.json")).status === 200, false);
    assert.equal((await call(s.port, "GET", "//evil.example/x")).status, 404);
    assert.equal((await call(s.port, "GET", "//")).status === 200, true, "// is the index, not another host");
    const index = await call(s.port, "GET", "/");
    assert.equal(index.status, 200);
    assert.match(index.text, /<title>Rattle LLM<\/title>/);
  } finally { s.stop(); }
});

test("e2e: core crash is reported and the core restarts", async () => {
  const s = await stack();
  try {
    const down = new Promise(r => s.core.once("down", r));
    (s.core as any).child.kill();
    await down;
    await new Promise(r => s.core.once("ready", r));
    assert.equal(s.core.restarts, 1);
    const r = await call(s.port, "POST", "/api/chat", { models: ["ok"], text: "after restart" });
    assert.equal(events(r.text).at(-1).t, "done");
  } finally { s.stop(); }
});
