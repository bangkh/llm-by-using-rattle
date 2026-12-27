import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { policy } from "../bridge.ts";

const bin = process.argv[2];
const api = policy(bin);
const prices = [0, 1250, 1500, 13500];
let cases = 0;
const t = performance.now();
for (let mask = 0; mask < 8; mask++) {
  for (let requested = 0; requested <= 3; requested++) {
    for (let task = 0; task < 3; task++) {
      const candidate = requested || task + 1;
      const model = mask & (1 << (candidate - 1)) ? candidate : 0;
      assert.deepEqual(await api.plan(requested, task, mask, 2000, 500, 14000, 500),
        { model, hold: prices[model] });
      cases++;
    }
  }
}
console.log(`${cases} plans, mean child process round trip ${((performance.now() - t) / cases).toFixed(2)} ms`);
const denied = { model: 0, hold: 0 };
assert.deepEqual(await api.plan(1, 0, 7, 1, 1, 2, 0), { model: 1, hold: 2 });
assert.deepEqual(await api.plan(1, 0, 7, 1, 1, 2, 1), denied);
assert.deepEqual(await api.plan(1, 0, 7, 1, 1, 2, 3), denied);
assert.deepEqual(await api.plan(3, 0, 7, 4294967295, 4294967295, 8e10, 0),
  { model: 3, hold: 77309411310 });
for (const [held, actual] of [[0, 0], [100, 0], [100, 60], [100, 100], [100, 120], [0, Number.MAX_SAFE_INTEGER]]) {
  const debit = Math.min(held, actual);
  assert.deepEqual(await api.settle(held, actual), { debit, release: held - debit, loss: actual - debit });
}
for (const n of [-1, 0.5, NaN, Infinity, 2 ** 53]) await assert.rejects(api.settle(0, n), RangeError);
await assert.rejects(api.plan(1, 0, 7, 1, 0, 1, 0), RangeError);
await assert.rejects(api.plan(1, 0, 7, 2 ** 32, 1, 1, 0), RangeError);
await assert.rejects(policy("/usr/bin/true").settle(0, 0), /Invalid policy response/);
await assert.rejects(policy("/usr/bin/false").settle(0, 0));
assert.equal(execFileSync(bin, ["settle", "-1", "0"], { encoding: "utf8" }).trim(), "invalid");
console.log("Rounding, limits, settlement and invalid calls passed");

function probe(...args: string[]) {
  return execFileSync(bin, args, { encoding: "utf8", timeout: 5000, env: {} }).trim();
}
assert.equal(probe("context", "100", "20", "30", "10", "15", "20", "6"), "2 5");
assert.equal(probe("context", "60", "20", "30", "10"), "0 0");
assert.equal(probe("context", "59", "20", "30", "10"), "invalid");
assert.equal(probe("tcp"), "tcp-ok");
console.log("Context budget and TCP loopback passed");

const child = spawn(bin, ["pipe"], { timeout: 10000, env: {} });
const closed = once(child, "close");
const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
async function receive() {
  const line = await lines.next();
  assert.equal(line.done, false);
  return JSON.parse(line.value);
}
try {
  const hello = '{"t":"hello","version":0}\n';
  child.stdin.write(hello.slice(0, 8));
  child.stdin.write(hello.slice(8));
  assert.deepEqual(await receive(), { t: "ready", version: 0, models: [] });
  const unknown = Buffer.from('{"t":"실험"}\n');
  child.stdin.write(unknown.subarray(0, 7));
  child.stdin.write(unknown.subarray(7));
  assert.equal((await receive()).code, "unknown_type");
  child.stdin.write("x".repeat(1048576) + "\n");
  assert.equal((await receive()).code, "unknown_type");
  child.stdin.write("x".repeat(1048577) + "\n" + hello);
  assert.equal((await receive()).code, "line_too_long");
  assert.equal((await receive()).t, "ready");
  child.stdin.end("incomplete");
  assert.equal((await lines.next()).done, true);
  assert.equal((await closed)[0], 0);
  console.log("JSONL handshake, size boundary, recovery and EOF passed");
} finally {
  child.kill();
}
