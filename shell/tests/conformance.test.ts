// Protocol conformance suite for any core (docs/core-protocol.md).
// Reference core:  node --test shell/tests/conformance.test.ts
// Rattle core:     CORE_CMD='["/path/to/core"]' node --test shell/tests/conformance.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { CoreDriver, FIXTURES, feed, tempData } from "./core-driver.ts";

const BASIC = readFileSync(resolve(FIXTURES, "sse/basic.sse"));
const BASIC_TEXT = "안녕하세요, Rattle 🦀\n두 번째 줄";
const MIDSTREAM_ERROR = readFileSync(resolve(FIXTURES, "sse/midstream-error.sse"));

async function started() {
  const core = new CoreDriver(tempData());
  const ready = await core.start();
  return { core, ready };
}

// Runs one chat with explicit models up to the http_request messages.
async function chat(core: CoreDriver, id: string, models: string[], text = "hi", conv: string | null = null) {
  core.send({ t: "chat", id, conv, models, text });
  const accepted = await core.next();
  assert.equal(accepted.t, "accepted");
  assert.equal(accepted.id, id);
  const reqs: any[] = [];
  let route: any = null;
  while (reqs.length < (models[0] === "auto" ? 1 : models.length)) {
    const m = await core.next();
    if (m.t === "route") { route = m; continue; }
    assert.equal(m.t, "http_request", JSON.stringify(m));
    reqs.push(m);
  }
  return { conv: accepted.conv, reqs, route };
}

// A query after the messages under test proves nothing else was emitted in between.
async function assertQuiet(core: CoreDriver) {
  core.send({ t: "list_models", id: "probe" });
  const m = await core.next();
  assert.equal(m.t, "result", `unexpected output before probe: ${JSON.stringify(m)}`);
  assert.equal(m.id, "probe");
}

test("hello gets ready with enabled models only", async () => {
  const { core, ready } = await started();
  assert.equal(ready.t, "ready");
  assert.equal(typeof ready.version, "string");
  assert.deepEqual(ready.models.map((m: any) => m.id), ["a", "b", "tiny"]);
  await core.close();
});

test("bad input is answered with errors and the core keeps running", async () => {
  const { core } = await started();
  core.raw("not json\n");
  assert.equal((await core.next()).code, "bad_json");
  core.send({ t: "no_such_type" });
  assert.equal((await core.next()).code, "unknown_type");
  core.send({ x: 1 });
  assert.equal((await core.next()).code, "bad_message");
  core.raw(Buffer.from([0xff, 0xfe, 0x0a]));
  assert.equal((await core.next()).t, "error");
  core.raw("x".repeat(1024 * 1024 + 10) + "\n");
  assert.equal((await core.next()).code, "line_too_long");
  await assertQuiet(core);
  await core.close();
});

test("a line split across many writes is read whole", async () => {
  const { core } = await started();
  const line = Buffer.from(JSON.stringify({ t: "list_models", id: "split" }) + "\n");
  for (const b of line) core.raw(Buffer.from([b]));
  const m = await core.next();
  assert.equal(m.id, "split");
  await core.close();
});

test("http_request is a valid OpenAI-compatible streaming call", async () => {
  const { core } = await started();
  const { reqs } = await chat(core, "u1", ["a"], "질문입니다");
  const r = reqs[0];
  assert.equal(r.endpoint, "openrouter");
  assert.equal(r.method, "POST");
  assert.equal(r.path, "/api/v1/chat/completions");
  assert.ok(r.headers.every(([k]: string[]) => ["content-type", "accept"].includes(k.toLowerCase())), "only allow-listed headers");
  const body = JSON.parse(Buffer.from(r.body_b64, "base64").toString("utf8"));
  assert.equal(body.model, "fake/a");
  assert.equal(body.stream, true);
  assert.equal(body.messages.at(-1).role, "user");
  assert.equal(body.messages.at(-1).content, "질문입니다");
  await core.close();
});

for (const size of [1, 2, 3, 5, 7, 64, 100000]) {
  test(`stream split into ${size}-byte chunks gives the same text and usage`, async () => {
    const { core } = await started();
    const { reqs } = await chat(core, "u1", ["a"]);
    feed(core, reqs[0].req, BASIC, size);
    const seen = await core.until(m => m.t === "done" || m.t === "error");
    const done = seen.at(-1);
    assert.equal(done.t, "done", JSON.stringify(done));
    assert.equal(done.model, "a");
    assert.deepEqual(done.usage, { input_tokens: 12, output_tokens: 7 });
    assert.equal(seen.filter(m => m.t === "delta").map(m => m.text).join(""), BASIC_TEXT);
    await assertQuiet(core);
    await core.close();
  });
}

test("CRLF line endings parse the same", async () => {
  const { core } = await started();
  const { reqs } = await chat(core, "u1", ["a"]);
  feed(core, reqs[0].req, Buffer.from(BASIC.toString("utf8").replaceAll("\n", "\r\n")), 3);
  const seen = await core.until(m => m.t === "done" || m.t === "error");
  assert.equal(seen.filter(m => m.t === "delta").map(m => m.text).join(""), BASIC_TEXT);
  await core.close();
});

test("compare mode: interleaved streams stay apart and each model finishes once", async () => {
  const { core } = await started();
  const { reqs } = await chat(core, "u1", ["a", "b"]);
  assert.notEqual(reqs[0].req, reqs[1].req);
  const [ra, rb] = reqs.map(r => r.req);
  for (const req of [ra, rb]) core.send({ t: "http_head", req, status: 200, headers: [] });
  for (let i = 0; i < BASIC.length; i += 9) {
    for (const req of [ra, rb]) core.send({ t: "http_chunk", req, b64: BASIC.subarray(i, i + 9).toString("base64") });
  }
  core.send({ t: "http_end", req: rb });
  core.send({ t: "http_end", req: ra });
  core.send({ t: "http_end", req: ra }); // duplicate end must be ignored
  let dones = 0;
  const all = await core.until(m => m.t === "done" && ++dones === 2);
  for (const model of ["a", "b"]) {
    assert.equal(all.filter(m => m.t === "delta" && m.model === model).map(m => m.text).join(""), BASIC_TEXT);
    assert.equal(all.filter(m => m.t === "done" && m.model === model).length, 1);
  }
  await assertQuiet(core);
  await core.close();
});

test("unknown req and late chunks change nothing", async () => {
  const { core } = await started();
  core.send({ t: "http_chunk", req: "nope", b64: BASIC.toString("base64") });
  core.send({ t: "http_end", req: "nope" });
  await assertQuiet(core);
  await core.close();
});

test("cancel aborts every request, reports once per model, ignores late data", async () => {
  const { core } = await started();
  const { reqs } = await chat(core, "u1", ["a", "b"]);
  core.send({ t: "http_head", req: reqs[0].req, status: 200, headers: [] });
  core.send({ t: "cancel", id: "u1" });
  const seen = await core.until(m => m.t === "error" && m.model === "b");
  const aborts = seen.filter(m => m.t === "http_abort").map(m => m.req).sort();
  assert.deepEqual(aborts, reqs.map(r => r.req).sort());
  assert.deepEqual(seen.filter(m => m.t === "error").map(m => [m.model, m.code]), [["a", "cancelled"], ["b", "cancelled"]]);
  feed(core, reqs[0].req, BASIC, 50);
  core.send({ t: "http_fail", req: reqs[1].req, reason: "aborted" });
  await assertQuiet(core);
  await core.close();
});

test("non-200 status becomes provider_http_<status>", async () => {
  const { core } = await started();
  const { reqs } = await chat(core, "u1", ["a"]);
  feed(core, reqs[0].req, Buffer.from('{"error":{"message":"bad key"}}'), 10, 401);
  const m = await core.next();
  assert.equal(m.t, "error");
  assert.equal(m.code, "provider_http_401");
  assert.match(m.message, /bad key/, "the provider's reason reaches the user");
  assert.equal(m.model, "a");
  await core.close();
});

test("an error event inside the stream ends that model with an error", async () => {
  const { core } = await started();
  const { reqs } = await chat(core, "u1", ["a"]);
  feed(core, reqs[0].req, MIDSTREAM_ERROR, 4);
  const seen = await core.until(m => m.t === "error" || m.t === "done");
  assert.equal(seen.at(-1).t, "error");
  assert.equal(seen.at(-1).code, "provider_error");
  assert.ok(seen.some(m => m.t === "http_abort"), "a stream error stops the transfer");
  await assertQuiet(core);
  await core.close();
});

test("http_fail becomes provider_unreachable", async () => {
  const { core } = await started();
  const { reqs } = await chat(core, "u1", ["a"]);
  core.send({ t: "http_fail", req: reqs[0].req, reason: "network_error" });
  const m = await core.next();
  assert.equal(m.code, "provider_unreachable");
  assert.equal(m.message, "network_error");
  await core.close();
});

test("auto mode routes by category to a tagged model", async () => {
  const { core } = await started();
  const coding = await chat(core, "u1", ["auto"], "이 파이썬 함수에서 에러가 나요");
  assert.equal(coding.route.model, "b");
  assert.equal(coding.route.category, "coding");
  const plain = await chat(core, "u2", ["auto"], "안녕");
  assert.equal(plain.route.model, "a");
  await core.close();
});

test("unknown model in compare mode fails only that model", async () => {
  const { core } = await started();
  core.send({ t: "chat", id: "u1", conv: null, models: ["a", "zzz"], text: "hi" });
  const seen = await core.until(m => m.t === "http_request");
  const err = seen.find(m => m.t === "error");
  assert.equal(err.code, "unknown_model");
  assert.equal(err.model, "zzz");
  await core.close();
});

test("a message that cannot fit the context window is refused", async () => {
  const { core } = await started();
  core.send({ t: "chat", id: "u1", conv: null, models: ["tiny"], text: "가".repeat(200) });
  const seen = await core.until(m => m.t === "error");
  assert.equal(seen.at(-1).code, "context_too_long");
  assert.ok(!seen.some(m => m.t === "http_request"));
  await core.close();
});

test("conversations persist across restart; history goes into the next request; delete hides it", async () => {
  const data = tempData();
  let core = new CoreDriver(data);
  await core.start();
  const first = await chat(core, "u1", ["a"], "첫 질문");
  feed(core, first.reqs[0].req, BASIC, 16);
  await core.until(m => m.t === "done");
  await core.close();

  core = new CoreDriver(data);
  await core.start();
  core.send({ t: "list_conversations", id: "q1" });
  const list = await core.next();
  assert.deepEqual(list.data.conversations.map((c: any) => c.conv), [first.conv]);
  core.send({ t: "get_conversation", id: "q2", conv: first.conv });
  const got = await core.next();
  assert.deepEqual(got.data.messages.map((m: any) => [m.role, m.text]), [["user", "첫 질문"], ["assistant", BASIC_TEXT]]);

  const second = await chat(core, "u2", ["a"], "두 번째", first.conv);
  assert.equal(second.conv, first.conv);
  const body = JSON.parse(Buffer.from(second.reqs[0].body_b64, "base64").toString("utf8"));
  assert.deepEqual(body.messages.slice(-3).map((m: any) => m.content), ["첫 질문", BASIC_TEXT, "두 번째"]);
  core.send({ t: "cancel", id: "u2" });
  await core.until(m => m.t === "error");

  core.send({ t: "delete_conversation", id: "q3", conv: first.conv });
  assert.equal((await core.next()).t, "result");
  core.send({ t: "list_conversations", id: "q4" });
  assert.deepEqual((await core.next()).data.conversations, []);
  core.send({ t: "get_conversation", id: "q5", conv: first.conv });
  assert.equal((await core.next()).code, "not_found");
  await core.close();
});

test("compare mode: history keeps a whole answer when the first model fails", async () => {
  for (const partial of [false, true]) {
    const { core } = await started();
    const { conv, reqs } = await chat(core, "u1", ["a", "b"], "첫 질문");
    if (partial) feed(core, reqs[0].req, MIDSTREAM_ERROR, 64);
    else feed(core, reqs[0].req, Buffer.from("no"), 2, 500);
    await core.until(m => m.t === "error" && m.model === "a");
    feed(core, reqs[1].req, BASIC, 64);
    await core.until(m => m.t === "done");
    core.send({ t: "get_conversation", id: "q", conv });
    const saved = (await core.next()).data.messages.filter((m: any) => m.role === "assistant");
    assert.deepEqual(saved.map((m: any) => [m.model, !!m.partial]), partial ? [["a", true], ["b", false]] : [["b", false]]);
    const next = await chat(core, "u2", ["a"], "두 번째", conv);
    const body = JSON.parse(Buffer.from(next.reqs[0].body_b64, "base64").toString("utf8"));
    assert.deepEqual(body.messages.slice(1).map((m: any) => m.content), ["첫 질문", BASIC_TEXT, "두 번째"]);
    await core.close();
  }
});

test("compare mode: history keeps the first model's answer when both finish", async () => {
  const { core } = await started();
  const { conv, reqs } = await chat(core, "u1", ["a", "b"], "첫 질문");
  feed(core, reqs[1].req, Buffer.from(BASIC.toString("utf8").replace("두 번째 줄", "b의 답")), 64);
  await core.until(m => m.t === "done");
  feed(core, reqs[0].req, BASIC, 64);
  await core.until(m => m.t === "done");
  const next = await chat(core, "u2", ["a"], "두 번째", conv);
  const body = JSON.parse(Buffer.from(next.reqs[0].body_b64, "base64").toString("utf8"));
  assert.deepEqual(body.messages.slice(1).map((m: any) => m.content), ["첫 질문", BASIC_TEXT, "두 번째"]);
  await core.close();
});

test("chat refuses repeated, empty and mixed auto models", async () => {
  const { core } = await started();
  for (const models of [["a", "a"], [""], [1], ["auto", "a"], [], ["a", "b", "tiny", "off"]]) {
    core.send({ t: "chat", id: "u1", conv: null, models, text: "hi" });
    const m = await core.next();
    assert.deepEqual([m.t, m.code, m.id], ["error", "bad_message", "u1"], JSON.stringify(models));
  }
  await assertQuiet(core);
  await core.close();
});

test("unknown conversation is refused", async () => {
  const { core } = await started();
  core.send({ t: "chat", id: "u1", conv: "c999", models: ["a"], text: "hi" });
  const m = await core.next();
  assert.equal(m.code, "not_found");
  assert.equal(m.id, "u1");
  await core.close();
});

test("an SSE line over 64 KiB ends that model with response_too_large; the core survives", async () => {
  const { core } = await started();
  const { reqs } = await chat(core, "u1", ["a"]);
  feed(core, reqs[0].req, Buffer.from("data: " + "x".repeat(70 * 1024)), 8192);
  const seen = await core.until(m => m.t === "error" || m.t === "done");
  assert.equal(seen.at(-1).code, "response_too_large");
  assert.ok(seen.some(m => m.t === "http_abort" && m.req === reqs[0].req), "limit must also stop the transfer");
  await assertQuiet(core);
  await core.close();
});

test("a conversation larger than one line is returned truncated, newest first kept", async () => {
  const { core } = await started();
  let conv: string | null = null;
  for (let i = 0; i < 3; i++) {
    core.send({ t: "chat", id: `u${i}`, conv, models: ["a"], text: `${i}` + "가".repeat(130 * 1024) });
    const seen = await core.until(m => m.t === "error");
    conv = seen[0].conv;
    assert.equal(seen.at(-1).code, "context_too_long");
  }
  core.send({ t: "get_conversation", id: "q", conv });
  const m = await core.next();
  assert.equal(m.t, "result");
  assert.equal(m.data.truncated, true);
  assert.ok(m.data.messages.length >= 1 && m.data.messages.length < 3);
  assert.equal(m.data.messages.at(-1).text[0], "2");
  await assertQuiet(core);
  await core.close();
});

test("many tiny data lines are parsed in linear time", async () => {
  const { core } = await started();
  const { reqs } = await chat(core, "u1", ["a"]);
  // 150k empty data lines in one event: quadratic size counting or buffer copying would time out.
  feed(core, reqs[0].req, Buffer.from("data:\n".repeat(150_000) + "\n" + BASIC.toString("utf8")), 512 * 1024);
  const seen = await core.until(m => m.t === "done" || m.t === "error", 5000);
  assert.equal(seen.at(-1).t, "done");
  await core.close();
});

// Limits count UTF-8 bytes, not UTF-16 units. Cases from Codex's cross-check of core/sse.
async function runSse(body: Buffer) {
  const { core } = await started();
  const { reqs } = await chat(core, "u1", ["a"]);
  feed(core, reqs[0].req, body, 512 * 1024);
  const seen = await core.until(m => m.t === "done" || m.t === "error", 10_000);
  await assertQuiet(core);
  await core.close();
  return { seen, req: reqs[0].req };
}
async function assertLimit(body: Buffer, over: boolean) {
  const { seen, req } = await runSse(body);
  const end = seen.at(-1);
  if (over) {
    assert.equal(end.code, "response_too_large", JSON.stringify(end));
    assert.ok(seen.some(m => m.t === "http_abort" && m.req === req), "limit must also stop the transfer");
  } else {
    assert.equal(end.t, "done", JSON.stringify(end));
  }
}

test("SSE line limit is 65,536 bytes before LF, counted in UTF-8 and including CR", async () => {
  const korean = "data: " + "가".repeat(21_843); // 65,535 B
  const emoji = "data: " + "🦀".repeat(16_382); // 65,534 B
  const cases: [string, boolean][] = [
    [korean, false], [korean + "x", false], [korean + "xx", true],
    [emoji + "x", false], [emoji + "xx", false], [emoji + "xxx", true],
    [korean + "\r", false], [korean + "x\r", true],
  ];
  for (const [line, over] of cases) {
    await assertLimit(Buffer.from(line + "\n\n" + BASIC.toString("utf8")), over);
  }
});

test("SSE event limit is 1 MiB of joined data, with LF only between values", async () => {
  const usage = '{"usage":{"prompt_tokens":1,"completion_tokens":2}}';
  // 16 values of 65,529 B + 16 joining LFs + the last value = 1,048,480 + n bytes.
  for (const [n, over] of [[95, false], [96, false], [97, true]] as const) {
    const lines = Array(16).fill("data: " + " ".repeat(65_529));
    lines.push("data: " + usage.padEnd(n, " "));
    await assertLimit(Buffer.from(lines.join("\n") + "\n\n" + BASIC.toString("utf8")), over);
  }
});

test("answer limit is 4 MiB of UTF-8 text; one more byte aborts", async () => {
  const delta = (s: string) => `data: ${JSON.stringify({ choices: [{ delta: { content: s } }] })}\n\n`;
  // 127 x 32,768 B + 32,764 B + n x "x" = 4,194,303 / 4,194,304 / 4,194,305 bytes.
  const head = delta("🦀".repeat(8192)).repeat(127);
  for (const [n, over] of [[3, false], [4, false], [5, true]] as const) {
    await assertLimit(Buffer.from(head + delta("🦀".repeat(8191) + "x".repeat(n)) + "data: [DONE]\n\n"), over);
  }
});

test("http_chunk: over 512 KiB is response_too_large, non-standard base64 is bad_message", async () => {
  const cases: [string, string][] = [
    [Buffer.alloc(512 * 1024 + 1, 32).toString("base64"), "response_too_large"], // 699,052 chars, same as 512 KiB
    ["aGk", "bad_message"], // missing padding
    ["aGl=", "bad_message"], // nonzero trailing bits
    ["aG k=", "bad_message"],
  ];
  for (const [b64, code] of cases) {
    const { core } = await started();
    const { reqs } = await chat(core, "u1", ["a"]);
    core.send({ t: "http_head", req: reqs[0].req, status: 200, headers: [] });
    core.send({ t: "http_chunk", req: reqs[0].req, b64 });
    const seen = await core.until(m => m.t === "done" || m.t === "error");
    assert.equal(seen.at(-1).code, code, b64.slice(0, 8));
    assert.ok(seen.some(m => m.t === "http_abort" && m.req === reqs[0].req));
    await assertQuiet(core);
    await core.close();
  }
});

test("an SSE event that is not UTF-8 or has a lone surrogate is skipped like bad JSON", async () => {
  const bad = Buffer.concat([
    Buffer.from('data: {"choices":[{"delta":{"content":"'), Buffer.from([0xff, 0xfe]), Buffer.from('"}}]}\n\n'),
    Buffer.from('data: {"choices":[{"delta":{"content":"\\ud800"}}]}\n\n'),
    BASIC,
  ]);
  const { seen } = await runSse(bad);
  assert.equal(seen.at(-1).t, "done");
  assert.equal(seen.filter(m => m.t === "delta").map(m => m.text).join(""), BASIC_TEXT);
});

test("an input line that is not UTF-8 or has a lone surrogate is bad_json", async () => {
  const { core } = await started();
  for (const line of [Buffer.from([0x7b, 0xff, 0x7d, 10]), Buffer.from('{"t":"list_models","id":"\\udc00"}\n')]) {
    core.child.stdin!.write(line);
    const m = await core.next();
    assert.equal(m.t, "error", JSON.stringify(m));
    assert.equal(m.code, "bad_json");
  }
  await assertQuiet(core);
  await core.close();
});

// Spending cap (core/budget). $1 per million tokens both ways = 1 micro-USD per token.
// The 3,000 cap fits one "hi" request (JSON bytes + 2,048 output tokens), but not two.
const PRICED = {
  spend_limit: 3000,
  models: [
    { id: "p", label: "Priced", endpoint: "openrouter", provider_model: "fake/p", tags: ["chat"], context_window: 32000, enabled: true,
      price: { input: 1_000_000, output: 1_000_000 } },
    { id: "free", label: "Free", endpoint: "ollama", provider_model: "fake/free", tags: [], context_window: 32000, enabled: true },
  ],
};

async function pricedCore(data = tempData(PRICED)) {
  const core = new CoreDriver(data);
  await core.start();
  return { core, data };
}
async function refused(core: CoreDriver, id: string, model = "p") {
  core.send({ t: "chat", id, conv: null, models: [model], text: "hi" });
  const seen = await core.until(m => m.t === "error" || m.t === "http_request");
  return seen.at(-1).t === "error" && seen.at(-1).code === "budget_exceeded";
}

test("spending cap holds the UTF-8 request body plus max output without shrinking context", async () => {
  // Multibyte text and JSON escapes fit a 2,100-token context only with the usual context estimate.
  const text = '가🦀\n"\\'.repeat(6);
  const models = [{ ...PRICED.models[0], context_window: 2100 }];
  const { core: probe } = await pricedCore(tempData({ models }));
  const { reqs } = await chat(probe, "probe", ["p"], text);
  await probe.close();
  const bytes = Buffer.from(reqs[0].body_b64, "base64");
  const hold = bytes.length + 2048;
  for (const spend_limit of [hold, hold - 1]) {
    const { core } = await pricedCore(tempData({ models, spend_limit }));
    core.send({ t: "chat", id: "u1", conv: null, models: ["p"], text });
    const reply = (await core.until(m => m.t === "http_request" || m.t === "error")).at(-1);
    await core.close();
    if (spend_limit === hold) assert.equal(reply.t, "http_request");
    else assert.equal(reply.code, "budget_exceeded");
  }
});

test("a request body over the JSON limit fails before the spending check", async () => {
  const models = [{ ...PRICED.models[0], context_window: 500_000 }];
  const { core } = await pricedCore(tempData({ models, spend_limit: 0 }));
  try {
    // The incoming chat fits one line. Adding the system prompt and HTTP body fields tips it over.
    core.send({ t: "chat", id: "u1", models: ["p"], text: "x".repeat(1024 * 1024 - 128) });
    const seen = await core.until(m => m.t === "error" || m.t === "http_request");
    assert.equal(seen.at(-1).code, "message_too_large");
  } finally { await core.close(); }
});

test("spending cap: a second open hold is refused, free models still run, done settles to actual usage", async () => {
  const { core } = await pricedCore();
  const first = await chat(core, "u1", ["p"]);
  assert.equal(await refused(core, "u2"), true, "two holds exceed the cap");
  assert.equal(await refused(core, "u3", "free"), false, "a free model costs nothing");
  // Done with usage 12 + 7 tokens: 19 micro-USD settled, the hold is released.
  feed(core, first.reqs[0].req, BASIC, 64);
  assert.equal((await core.until(m => m.t === "done" && m.id === "u1")).at(-1).t, "done");
  assert.equal(await refused(core, "u4"), false, "after settling, the next hold fits");
  await core.close();
});

test("spending cap fails closed: only a non-200 answer is free; no usage, http_fail and cancel charge the hold", async () => {
  const sse = (text: string) => Buffer.from(text);
  const NO_USAGE = sse("data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\ndata: [DONE]\n\n");
  const NEGATIVE = sse('data: {"choices":[{"delta":{"content":"hi"}}],"usage":{"prompt_tokens":-5,"completion_tokens":-5}}\n\ndata: [DONE]\n\n');
  const cases: [string, (core: CoreDriver, req: string) => void, boolean][] = [
    ["status 500", (core, req) => feed(core, req, sse("no"), 2, 500), false],
    ["http_fail before any head", (core, req) => core.send({ t: "http_fail", req, reason: "timeout" }), true],
    ["http_fail after status 200", (core, req) => {
      core.send({ t: "http_head", req, status: 200, headers: [] });
      core.send({ t: "http_fail", req, reason: "reset" });
    }, true],
    ["done without usage", (core, req) => feed(core, req, NO_USAGE, 64), true],
    ["done with negative usage", (core, req) => feed(core, req, NEGATIVE, 64), true],
    ["cancel after status 200", (core, req) => {
      core.send({ t: "http_head", req, status: 200, headers: [] });
      core.send({ t: "cancel", id: "u1" });
    }, true],
  ];
  for (const [name, end, charged] of cases) {
    const { core } = await pricedCore();
    const r = await chat(core, "u1", ["p"]);
    end(core, r.reqs[0].req);
    await core.until(m => (m.t === "done" || m.t === "error") && m.id === "u1");
    assert.equal(await refused(core, "u2"), charged, name);
    await core.close();
  }
});

test("spending cap: a request open at shutdown is charged its hold after restart", async () => {
  let { core, data } = await pricedCore();
  await chat(core, "u1", ["p"]);
  await core.close();
  ({ core } = await pricedCore(data));
  assert.equal(await refused(core, "u2"), true);
  await core.close();
});

test("spending cap: settled usage survives restart", async () => {
  let { core, data } = await pricedCore();
  const r = await chat(core, "u1", ["p"]);
  feed(core, r.reqs[0].req, BASIC, 64);
  await core.until(m => m.t === "done");
  await core.close();
  ({ core } = await pricedCore(data));
  assert.equal(await refused(core, "u2"), false, "19 spent + one hold still fits");
  await core.close();
  ({ core } = await pricedCore(tempData({ ...PRICED, spend_limit: 0 })));
  assert.equal(await refused(core, "u3"), true, "a zero cap refuses any priced request");
  assert.equal(await refused(core, "u4", "free"), false);
  await core.close();
  // Overrun: usage far above the hold. Afterwards priced requests are refused, free ones still run.
  ({ core } = await pricedCore());
  const over = await chat(core, "u5", ["p"]);
  feed(core, over.reqs[0].req, Buffer.from(BASIC.toString("utf8").replace(/"prompt_tokens":\d+/, "\"prompt_tokens\":9000")), 64);
  await core.until(m => m.t === "done");
  assert.equal(await refused(core, "u6"), true);
  assert.equal(await refused(core, "u7", "free"), false);
  await core.close();
});

test("spending cap: a paid model without a price stops the start; without a cap it is allowed", async () => {
  const { price: _, ...unpriced } = PRICED.models[0];
  assert.notEqual(await new CoreDriver(tempData({ spend_limit: 3000, models: [unpriced] })).close(), 0);
  assert.equal(await new CoreDriver(tempData({ models: [unpriced] })).close(), 0);
  assert.equal(await new CoreDriver(tempData({ spend_limit: 3000, models: [{ ...unpriced, price: { input: 0, output: 0 } }] })).close(), 0);
});

// One core/store frame with an empty body.
function frame(header: object) {
  const h = Buffer.from(JSON.stringify(header));
  const f = Buffer.alloc(8 + h.length + 4);
  f.writeUInt32LE(h.length, 0);
  h.copy(f, 8);
  let a = 1, b = 0;
  for (const x of f.subarray(0, 8 + h.length)) { a = (a + x) % 65521; b = (b + a) % 65521; }
  f.writeUInt32LE(b * 65536 + a, 8 + h.length);
  return f;
}

test("spending cap: what the other core spent in this folder counts, settled or still held", async () => {
  // The cap is 3000 and one request needs a little over 2048. Each core ignores its own kind of file name here.
  const { core, data } = await pricedCore();
  await chat(core, "u1", ["free"]);
  await core.close();
  const own = existsSync(resolve(data.dir, "log.bin")) ? "log.bin" : "reference-log.jsonl";
  const write = (dir: string, records: [string, string, number][]) => own === "log.bin"
    ? writeFileSync(resolve(dir, "reference-log.jsonl"), records.map(([k, req, micro]) => JSON.stringify({ k, req, micro }) + "\n").join(""))
    : writeFileSync(resolve(dir, "log.bin"), Buffer.concat(records.map(([k, req, micro]) => frame({ [k]: req, micro }))));
  const cases: [[string, string, number][], boolean][] = [
    [[["hold", "r1", 2900], ["settle", "r1", 10]], false],
    [[["hold", "r1", 2900], ["settle", "r1", 2900]], true],
    [[["settle", "r1", 10], ["hold", "r1", 2900]], true],
  ];
  for (const [records, want] of cases) {
    const other = tempData(PRICED);
    write(other.dir, records);
    const { core } = await pricedCore(other);
    assert.equal(await refused(core, "u1"), want, JSON.stringify(records));
    await core.close();
  }
  // A damaged record of the other core must not count as nothing.
  const broken = tempData(PRICED);
  write(broken.dir, cases[1][0]);
  const file = resolve(broken.dir, own === "log.bin" ? "reference-log.jsonl" : "log.bin");
  const bytes = readFileSync(file);
  bytes[2] = 1;
  writeFileSync(file, bytes);
  assert.notEqual(await new CoreDriver(broken).close(), 0);
});

test("damage before the end of the log stops the start and changes nothing", async () => {
  const data = tempData();
  const core = new CoreDriver(data);
  await core.start();
  for (const id of ["u1", "u2", "u3"]) await chat(core, id, ["a"]);
  await core.close();
  const log = resolve(data.dir, existsSync(resolve(data.dir, "log.bin")) ? "log.bin" : "reference-log.jsonl");
  const bytes = readFileSync(log);
  bytes[2] = 1; // a frame length past the end of the file, or a control character in JSON
  writeFileSync(log, bytes);
  assert.notEqual(await new CoreDriver(data).close(), 0);
  assert.deepEqual(readFileSync(log), bytes);
  assert.equal(existsSync(resolve(data.dir, "log-tails")), false);
});

// A complete binary frame for {} with a bad checksum. It is also an unterminated JSONL tail.
const damagedTail = Buffer.from([2, 0, 0, 0, 0, 0, 0, 0, 0x7b, 0x7d, 0, 0, 0, 0]);

async function damagedLog() {
  const data = tempData();
  const core = new CoreDriver(data);
  try {
    await core.start();
    await chat(core, "u1", ["a"]);
  } finally { await core.close(); }
  const name = existsSync(resolve(data.dir, "log.bin")) ? "log.bin" : "reference-log.jsonl";
  const log = resolve(data.dir, name);
  const good = readFileSync(log);
  appendFileSync(log, damagedTail);
  return { data, name, log, good, backups: resolve(data.dir, "log-tails") };
}

test("log recovery saves just the damaged tail and never overwrites an earlier backup", async () => {
  const { data, name, log, good, backups } = await damagedLog();
  mkdirSync(backups);
  writeFileSync(resolve(backups, name + ".0"), "previous");
  assert.equal(await new CoreDriver(data).close(), 0);
  assert.deepEqual(readFileSync(log), good);
  assert.equal(readFileSync(resolve(backups, name + ".0"), "utf8"), "previous");
  assert.deepEqual(readFileSync(resolve(backups, name + ".1")), damagedTail);
});

test("log recovery refuses to start without a backup and leaves the original intact", async () => {
  const { data, log, good, backups } = await damagedLog();
  writeFileSync(backups, "path is blocked");
  const code = await new CoreDriver(data).close();
  assert.deepEqual(readFileSync(log), Buffer.concat([good, damagedTail]));
  assert.ok(code !== null && code !== 0);
});

test("a torn log tail is cut off at start, so later records survive the next restart", async () => {
  const data = tempData();
  let core = new CoreDriver(data);
  await core.start();
  const first = await chat(core, "u1", ["a"], "첫 질문");
  feed(core, first.reqs[0].req, BASIC, 64);
  await core.until(m => m.t === "done");
  await core.close();
  // Simulate an interrupted append on every log the core keeps: a frame prefix with no newline.
  for (const f of readdirSync(data.dir)) {
    if (f !== "models.json") appendFileSync(resolve(data.dir, f), Buffer.from([5, 0, 0, 0, 9, 0, 0, 0, 0x7b]));
  }
  core = new CoreDriver(data);
  await core.start();
  const second = await chat(core, "u2", ["a"], "두 번째", first.conv);
  feed(core, second.reqs[0].req, BASIC, 64);
  await core.until(m => m.t === "done");
  await core.close();
  core = new CoreDriver(data);
  await core.start();
  core.send({ t: "get_conversation", id: "q", conv: first.conv });
  const got = await core.next();
  assert.deepEqual(got.data.messages.map((m: any) => m.text), ["첫 질문", BASIC_TEXT, "두 번째", BASIC_TEXT]);
  await core.close();
});
