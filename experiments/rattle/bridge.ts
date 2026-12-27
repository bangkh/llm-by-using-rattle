import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execute = promisify(execFile);

function uint(n: number, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(n) || n < 0 || n > max) throw new RangeError("Invalid integer");
  return n;
}

// The server chooses this path once. Never accept a program or flags from a client.
export function policy(binary: string) {
  async function call(op: string, args: number[], count: number) {
    const { stdout } = await execute(binary, [op, ...args.map(String)], {
      timeout: 3000, maxBuffer: 256, env: {}, encoding: "utf8",
    });
    const parts = stdout.trim().split(" ");
    if (parts.length !== count || parts.some(x => !/^(0|[1-9][0-9]*)$/.test(x))) {
      throw new Error("Invalid policy response");
    }
    return parts.map(x => uint(Number(x)));
  }
  return {
    async plan(requested: number, task: number, mask: number, prompt: number,
               maxOutput: number, balance: number, held: number) {
      if (maxOutput === 0) throw new RangeError("Missing output limit");
      const [model, hold] = await call("plan", [
        uint(requested, 3), uint(task, 2), uint(mask, 7), uint(prompt, 0xffffffff),
        uint(maxOutput, 0xffffffff), uint(balance), uint(held),
      ], 2);
      if (model > 3 || (model === 0) !== (hold === 0) ||
          (model !== 0 && (!(mask & (1 << (model - 1))) || model !== (requested || task + 1))) ||
          hold > Math.max(0, balance - held)) throw new Error("Inconsistent plan");
      return { model, hold };
    },
    async settle(held: number, actual: number) {
      const [debit, release, loss] = await call("settle", [uint(held), uint(actual)], 3);
      if (debit !== Math.min(held, actual) || release !== held - debit || loss !== actual - debit) {
        throw new Error("Inconsistent settlement");
      }
      return { debit, release, loss };
    },
  };
}
