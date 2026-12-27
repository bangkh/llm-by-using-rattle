// JSON Lines framing for the core pipe. Mirrors the core's own rule (docs/core-protocol.md §3):
// keep at most MAX_LINE bytes before "\n"; past that, drop bytes until the next "\n".
export const MAX_LINE = 1024 * 1024;

export type Frame = { line: string } | { overflow: true };

export class LineReader {
  private parts: Buffer[] = [];
  private size = 0;
  private discarding = false;

  push(chunk: Buffer): Frame[] {
    const out: Frame[] = [];
    let start = 0;
    while (start < chunk.length) {
      const nl = chunk.indexOf(10, start);
      const end = nl < 0 ? chunk.length : nl;
      if (!this.discarding) {
        const piece = chunk.subarray(start, end);
        if (this.size + piece.length > MAX_LINE) {
          this.discarding = true;
          this.parts = [];
          this.size = 0;
        } else {
          this.parts.push(piece);
          this.size += piece.length;
        }
      }
      if (nl < 0) break;
      if (this.discarding) out.push({ overflow: true });
      else out.push({ line: Buffer.concat(this.parts).toString("utf8") });
      this.parts = [];
      this.size = 0;
      this.discarding = false;
      start = nl + 1;
    }
    // Copy kept slices so the caller may reuse its buffer.
    this.parts = this.parts.map(p => Buffer.from(p));
    return out;
  }
}

export function encodeLine(msg: unknown): string {
  const s = JSON.stringify(msg) + "\n";
  if (Buffer.byteLength(s) > MAX_LINE) throw new RangeError("Message exceeds line limit");
  return s;
}
