import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { parseJson, LineReader, encodeLine } from "./jsonl.ts";
import { PROTOCOL_VERSION, validate, type CoreMessage, type ModelInfo } from "./protocol.ts";

// Bytes queued for a core that is not reading. New work stops at the first cap;
// in-flight response bytes may go up to the second, past which the core is treated as hung and restarted.
export const MAX_PENDING_BYTES = 8 * 1024 * 1024;
export const MAX_FORCED_BYTES = 64 * 1024 * 1024;
const READY_TIMEOUT_MS = 10_000;
// Generous: with a local model loaded, this PC swaps and even a healthy core can be slow for seconds.
const ANSWER_TIMEOUT_MS = 30_000;

// Runs the core as a child process and restarts it when it dies.
// Events: "message" (CoreMessage), "ready" (models), "down" (reason).
export class Core extends EventEmitter {
  restarts = 0;
  models: ModelInfo[] = [];
  private child: ChildProcess | null = null;
  private ready = false;
  private stopped = false;
  private readonly cmd: string;
  private readonly args: string[];
  private readonly answerMs: number;
  private waiting: NodeJS.Timeout | undefined;

  constructor(cmd: string, args: string[], answerMs = ANSWER_TIMEOUT_MS) {
    super();
    this.answerMs = answerMs;
    this.cmd = cmd;
    this.args = args;
  }

  get isReady() { return this.ready; }

  start() {
    this.stopped = false;
    // No shell, no inherited environment: the core never sees secrets.
    const child = spawn(this.cmd, this.args, { stdio: ["pipe", "pipe", "inherit"], env: {}, shell: false });
    this.child = child;
    this.ready = false;
    const reader = new LineReader();
    const timer = setTimeout(() => this.fail(child, "ready_timeout"), READY_TIMEOUT_MS);

    child.stdout!.on("data", (chunk: Buffer) => {
      this.answered();
      for (const f of reader.push(chunk)) {
        if ("overflow" in f) { this.emit("protocol_error", "line_too_long"); continue; }
        let msg: CoreMessage | null = null;
        try { msg = f.line === null ? null : validate(parseJson(f.line)); } catch { msg = null; }
        if (!msg) { this.emit("protocol_error", "bad_message"); continue; }
        if (msg.t === "ready") {
          clearTimeout(timer);
          this.ready = true;
          this.models = msg.models;
          this.emit("ready", msg.models);
          continue;
        }
        this.emit("message", msg);
      }
    });
    child.stdin!.on("error", () => {});
    const gone = (reason: string) => {
      clearTimeout(timer);
      if (this.child !== child) return;
      this.answered();
      this.child = null;
      this.ready = false;
      this.emit("down", reason);
      if (!this.stopped) {
        this.restarts++;
        // Back off so a core that dies at startup cannot spin the CPU.
        setTimeout(() => { if (!this.stopped) this.start(); }, Math.min(5000, 200 * this.restarts));
      }
    };
    // A failed spawn emits "error" without "exit".
    child.on("error", err => { if (child.pid === undefined) gone("spawn_failed: " + err.message); });
    child.on("exit", (code, signal) => gone(`exit code=${code} signal=${signal}`));
    this.write({ t: "hello", version: PROTOCOL_VERSION }, true);
  }

  // Returns false when the core is not ready or its input queue is full.
  // force: response bytes for a request already in flight. Dropping one would corrupt the stream,
  // so they get the larger cap; past it the core is restarted and in-flight requests fail cleanly.
  // Every chat and query gets an answer at once, so a core silent for answerMs after one is hung: restart it.
  send(msg: { t: string }, force = false): boolean {
    const child = this.child;
    if (!this.ready || !child || !this.write(msg, force)) return false;
    if (!force && msg.t !== "cancel") this.waiting ??= setTimeout(() => this.fail(child, "no_answer"), this.answerMs);
    return true;
  }

  private answered() {
    clearTimeout(this.waiting);
    this.waiting = undefined;
  }

  stop() {
    this.stopped = true;
    this.child?.kill();
  }

  private write(msg: object, force: boolean): boolean {
    const child = this.child;
    if (!child || !child.stdin!.writable) return false;
    const queued = child.stdin!.writableLength;
    if (!force && queued > MAX_PENDING_BYTES) return false;
    if (queued > MAX_FORCED_BYTES) { this.fail(child, "input_queue_full"); return false; }
    child.stdin!.write(encodeLine(msg));
    return true;
  }

  private fail(child: ChildProcess, reason: string) {
    this.emit("protocol_error", reason);
    child.kill();
  }
}
