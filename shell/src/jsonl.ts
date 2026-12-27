// JSON Lines framing for the core pipe. Mirrors the core's own rule (docs/core-protocol.md §3):
// keep at most MAX_LINE bytes before "\n" (the LF itself not counted); past that, drop bytes until the next "\n".
export const MAX_LINE = 1024 * 1024;

// line is null when the bytes are not valid UTF-8 (the Rust core refuses them too).
export type Frame = { line: string | null } | { overflow: true };
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function decodeUtf8(bytes: Uint8Array): string | null {
  try { return utf8.decode(bytes); } catch { return null; }
}

// JSON.parse that also refuses lone surrogates ("\ud800") in keys and strings, as core/json does.
export function parseJson(s: string): any {
  return JSON.parse(s, (k, v) => {
    if (!k.isWellFormed() || (typeof v === "string" && !v.isWellFormed())) throw new SyntaxError("lone surrogate");
    return v;
  });
}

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
      else out.push({ line: decodeUtf8(Buffer.concat(this.parts)) });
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
  // Repair lone surrogates (e.g. from slicing text at a fixed length) so the peer never refuses the line.
  const s = JSON.stringify(msg, (_k, v) => typeof v === "string" ? v.toWellFormed() : v);
  if (Buffer.byteLength(s) > MAX_LINE) throw new RangeError("Message exceeds line limit");
  return s + "\n";
}
