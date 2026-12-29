// Compares two or more cores that speak the same protocol, on the same input, in turns.
// Usage (Linux): node shell/dev/compare.ts '{"rattle":["/path/llm-core-rattle"],"typescript":["node","shell/reference-core/main.ts"]}'
// Put the programs and LLM_TMP on the same Linux disk: /mnt drives in WSL are slow and would skew the start time.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { cpus, release } from "node:os";
import { CoreDriver, feed, tempData } from "../tests/core-driver.ts";

function count(name: string, fallback: number) {
  const n = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(n) || n < 1) throw new Error(name + " must be a positive integer");
  return n;
}
const ROUNDS = count("BENCH_ROUNDS", 7), CHATS = count("BENCH_CHATS", 300),
  EVENTS = count("BENCH_EVENTS", 20_000), WAIT = 120_000;
const cores: Record<string, string[]> = JSON.parse(process.argv[2] ?? "{}");
if (!cores || Array.isArray(cores) || typeof cores !== "object" || !Object.keys(cores).length ||
    Object.values(cores).some(c => !Array.isArray(c) || !c.length || c.some(x => typeof x !== "string" || !x.length))) {
  throw new Error("Provide a JSON object of named nonempty command arrays");
}
const event = (o: object) => `data: ${JSON.stringify(o)}\n\n`;
const delta = (content: string) => event({ choices: [{ delta: { content } }] });
const END = event({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 20 } }) + "data: [DONE]\n\n";
const SHORT = Buffer.from(delta("안녕하세요. ") + delta("무엇을 도와드릴까요?") + END);
const LONG = Buffer.from(delta("토큰 ").repeat(EVENTS) + END);

async function chat(core: CoreDriver, id: string, body: Buffer, size: number) {
  core.send({ t: "chat", id, conv: null, models: ["auto"], text: "오늘 저녁 메뉴 추천해줘 " + id });
  const req = (await core.until(m => m.t === "http_request", WAIT)).at(-1).req;
  feed(core, req, body, size);
  const seen = await core.until(m => m.t === "done" || m.t === "error", WAIT);
  assert.equal(seen.at(-1).t, "done");
  return seen.filter(m => m.t === "delta").map(m => m.text).join("");
}

async function timed<T>(f: () => Promise<T>): Promise<[number, T]> {
  const t = performance.now();
  const r = await f();
  return [performance.now() - t, r];
}
const kib = (core: CoreDriver, key: string) =>
  Number(new RegExp(`${key}:\\s+(\\d+)`).exec(readFileSync(`/proc/${core.child.pid}/status`, "utf8"))![1]) / 1024;

async function run() {
  const data = tempData();
  const open = async () => { const core = new CoreDriver(data); assert.equal((await core.start()).t, "ready"); return core; };
  const [start, core] = await timed(open);
  const idle = kib(core, "VmRSS");
  const [chats] = await timed(async () => { for (let i = 0; i < CHATS; i++) await chat(core, "c" + i, SHORT, 4096); });
  const [stream, text] = await timed(() => chat(core, "long", LONG, 1024));
  assert.equal(text, "토큰 ".repeat(EVENTS));
  const peak = kib(core, "VmHWM");
  await core.close();
  const [replay, again] = await timed(open);
  await again.close();
  return { "start ms": start, "idle MiB": idle, "ms per short chat": chats / CHATS, "long answer ms": stream, "peak MiB": peak, "restart with log ms": replay };
}

const results: Record<string, Awaited<ReturnType<typeof run>>[]> = Object.create(null);
const entries = Object.entries(cores);
// The first round only warms the disk cache.
for (let i = 0; i <= ROUNDS; i++) {
  // Rotate the first core each round to reduce systematic ordering effects.
  for (let j = 0; j < entries.length; j++) {
    const [name, cmd] = entries[(i + j) % entries.length];
    // CoreDriver intentionally starts children with an empty environment.
    process.env.CORE_CMD = JSON.stringify(cmd[0] === "node" ? [process.execPath, ...cmd.slice(1)] : cmd);
    const r = await run();
    if (i) (results[name] ??= []).push(r);
  }
}
if (process.argv.includes("--json")) {
  console.log(JSON.stringify({ rounds: ROUNDS, chats: CHATS, events: EVENTS, node: process.version,
    platform: process.platform, arch: process.arch, kernel: release(), cpu: cpus()[0]?.model,
    commands: cores, samples: results }, null, 2));
} else for (const [name, rs] of Object.entries(results)) {
  console.log(name);
  for (const key of Object.keys(rs[0]) as (keyof typeof rs[0])[]) {
    const v = rs.map(r => r[key]).sort((a, b) => a - b);
    console.log(`  ${key}: median ${((v[(v.length - 1) >> 1] + v[v.length >> 1]) / 2).toFixed(2)} (min ${v[0].toFixed(2)}, max ${v.at(-1)!.toFixed(2)})`);
  }
}
