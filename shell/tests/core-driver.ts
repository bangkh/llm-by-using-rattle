// Drives a core process over its pipes for conformance tests.
// CORE_CMD: JSON array, the core program and leading args. Default: the TypeScript reference core.
// The driver appends: --data <dir> --models <file>.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { LineReader } from "../src/jsonl.ts";

const here = import.meta.dirname;
export const FIXTURES = resolve(here, "../../fixtures");

export const TEST_MODELS = {
  models: [
    { id: "a", label: "Model A", endpoint: "openrouter", provider_model: "fake/a", tags: ["chat"], context_window: 32000, enabled: true },
    { id: "b", label: "Model B", endpoint: "openrouter", provider_model: "fake/b", tags: ["coding", "analysis"], context_window: 32000, enabled: true },
    { id: "tiny", label: "Tiny", endpoint: "ollama", provider_model: "fake/tiny", tags: ["writing"], context_window: 2100, enabled: true },
    { id: "off", label: "Disabled", endpoint: "openrouter", provider_model: "fake/off", tags: ["chat"], context_window: 32000, enabled: false },
  ],
};

export function coreCommand(): [string, string[]] {
  if (process.env.CORE_CMD) {
    const [cmd, ...args] = JSON.parse(process.env.CORE_CMD);
    return [cmd, args];
  }
  return [process.execPath, [resolve(here, "../reference-core/main.ts")]];
}

// Test data goes to the D drive when there is one (C is nearly full on the dev PC). LLM_TMP overrides.
const TMP_ROOT = process.env.LLM_TMP
  ?? (existsSync("D:/") ? "D:/llm-by_using_rattle-tmp" : existsSync("/mnt/d") ? "/mnt/d/llm-by_using_rattle-tmp" : tmpdir());
const made: string[] = [];
process.on("exit", () => { for (const d of made) rmSync(d, { recursive: true, force: true }); });

export function tempData(models: object = TEST_MODELS) {
  mkdirSync(TMP_ROOT, { recursive: true });
  const dir = mkdtempSync(resolve(TMP_ROOT, "core-test-"));
  made.push(dir);
  const file = resolve(dir, "models.json");
  writeFileSync(file, JSON.stringify(models));
  return { dir, file };
}

export class CoreDriver {
  child: ChildProcess;
  private queue: any[] = [];
  private waiters: ((m: any) => void)[] = [];
  exited: Promise<number | null>;

  constructor(data: { dir: string; file: string }) {
    const [cmd, args] = coreCommand();
    this.child = spawn(cmd, [...args, "--data", data.dir, "--models", data.file], { stdio: ["pipe", "pipe", "inherit"], env: {} });
    const reader = new LineReader();
    this.child.stdout!.on("data", (c: Buffer) => {
      for (const f of reader.push(c)) {
        const m = "overflow" in f ? { t: "__overflow" } : JSON.parse(f.line);
        const w = this.waiters.shift();
        if (w) w(m); else this.queue.push(m);
      }
    });
    this.exited = new Promise(r => this.child.on("exit", code => r(code)));
  }

  send(m: object) { this.child.stdin!.write(JSON.stringify(m) + "\n"); }
  raw(s: string | Buffer) { this.child.stdin!.write(s); }

  next(timeoutMs = 3000): Promise<any> {
    const m = this.queue.shift();
    if (m) return Promise.resolve(m);
    return new Promise((res, rej) => {
      const t = setTimeout(() => { this.waiters = this.waiters.filter(w => w !== done); rej(new Error("core did not answer")); }, timeoutMs);
      const done = (x: any) => { clearTimeout(t); res(x); };
      this.waiters.push(done);
    });
  }

  // Reads until pred matches; returns everything read, the match last.
  async until(pred: (m: any) => boolean, timeoutMs = 3000) {
    const seen: any[] = [];
    for (;;) {
      const m = await this.next(timeoutMs);
      seen.push(m);
      if (pred(m)) return seen;
    }
  }

  async start() {
    this.send({ t: "hello", version: "0.2" });
    return this.next();
  }

  close() { this.child.stdin!.end(); return this.exited; }
}

// Sends an SSE body to the core for one req, split into chunks of `size` bytes.
export function feed(core: CoreDriver, req: string, body: Buffer, size: number, status = 200) {
  core.send({ t: "http_head", req, status, headers: [["content-type", "text/event-stream"]] });
  for (let i = 0; i < body.length; i += size) {
    core.send({ t: "http_chunk", req, b64: body.subarray(i, i + size).toString("base64") });
  }
  core.send({ t: "http_end", req });
}
