// Messages of docs/core-protocol.md. The shell trusts nothing the core sends: validate() checks shape only.
export const PROTOCOL_VERSION = "0.2";
export const MAX_RAW_CHUNK = 512 * 1024;

export type Header = [string, string];
export type Usage = { input_tokens: number; output_tokens: number };
export type ModelInfo = { id: string; label: string; tags: string[] };

export type CoreMessage =
  | { t: "ready"; version: string; models: ModelInfo[] }
  | { t: "accepted"; id: string; conv: string }
  | { t: "route"; id: string; model: string; category: string }
  | { t: "http_request"; req: string; endpoint: string; method: string; path: string; headers: Header[]; body_b64: string }
  | { t: "http_abort"; req: string }
  | { t: "delta"; id: string; model: string; text: string }
  | { t: "done"; id: string; model: string; usage: Usage }
  | { t: "result"; id: string; data: unknown }
  | { t: "error"; id?: string; req?: string; model?: string; code: string; message: string };

const str = (v: unknown) => typeof v === "string";
const opt = (v: unknown) => v === undefined || typeof v === "string";
const nat = (v: unknown) => Number.isSafeInteger(v) && (v as number) >= 0;
const headers = (v: unknown) =>
  Array.isArray(v) && v.every(h => Array.isArray(h) && h.length === 2 && str(h[0]) && str(h[1]));
const models = (v: unknown) =>
  Array.isArray(v) && v.every(m => m && str(m.id) && str(m.label) && Array.isArray(m.tags) && m.tags.every(str));

export function validate(m: any): CoreMessage | null {
  if (!m || typeof m !== "object" || Array.isArray(m)) return null;
  switch (m.t) {
    case "ready": return str(m.version) && models(m.models) ? m : null;
    case "accepted": return str(m.id) && str(m.conv) ? m : null;
    case "route": return str(m.id) && str(m.model) && str(m.category) ? m : null;
    case "http_request":
      return str(m.req) && str(m.endpoint) && str(m.method) && str(m.path) && headers(m.headers) && str(m.body_b64) ? m : null;
    case "http_abort": return str(m.req) ? m : null;
    case "delta": return str(m.id) && str(m.model) && str(m.text) ? m : null;
    case "done":
      return str(m.id) && str(m.model) && m.usage && nat(m.usage.input_tokens) && nat(m.usage.output_tokens) ? m : null;
    case "result": return str(m.id) && "data" in m ? m : null;
    case "error": return opt(m.id) && opt(m.req) && opt(m.model) && str(m.code) && str(m.message) ? m : null;
    default: return null;
  }
}
