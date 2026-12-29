import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { MAX_RAW_CHUNK, type Header } from "./protocol.ts";

// Where the core may send requests. Anything else is refused before any network I/O.
export type Endpoint = { base: string; paths: string[]; key?: string; timeoutMs?: number };
export type Endpoints = Record<string, Endpoint>;

const METHODS = new Set(["POST"]);
const HEADER_NAMES = new Set(["content-type", "accept"]);
const MAX_BODY = 4 * 1024 * 1024;
export const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const TIMEOUT_MS = 180_000;

// A base URL override is for local fakes only: loopback http, and the key is never attached to it.
export function overrideBase(value: string | undefined): string | undefined {
  if (value === undefined || value === "") return undefined;
  let u: URL;
  try { u = new URL(value); } catch { throw new Error("Base URL override is not a URL"); }
  if (u.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(u.hostname) || u.username || u.password) {
    throw new Error("Base URL override must be http://127.0.0.1, localhost or [::1]");
  }
  return u.origin;
}

export type HttpRequest = { req: string; endpoint: string; method: string; path: string; headers: Header[]; body_b64: string };
type Send = (msg: { t: string; req: string; [k: string]: unknown }) => void;

export function check(r: HttpRequest, endpoints: Endpoints): string | null {
  const ep = Object.hasOwn(endpoints, r.endpoint) ? endpoints[r.endpoint] : undefined;
  if (!ep) return "endpoint_not_allowed";
  if (!ep.paths.includes(r.path)) return "path_not_allowed";
  if (!METHODS.has(r.method)) return "method_not_allowed";
  if (r.headers.some(([k]) => !HEADER_NAMES.has(k.toLowerCase()))) return "header_not_allowed";
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(r.body_b64) || r.body_b64.length % 4 !== 0) return "bad_body";
  if (r.body_b64.length / 4 * 3 > MAX_BODY) return "body_too_large";
  return null;
}

// Performs one delegated request and reports raw bytes back to the core.
// The core parses everything; the shell only moves bytes.
export async function perform(r: HttpRequest, endpoints: Endpoints, send: Send, signal: AbortSignal) {
  const bad = check(r, endpoints);
  if (bad) { send({ t: "http_fail", req: r.req, reason: bad }); return; }
  const ep = endpoints[r.endpoint];
  const headers: Record<string, string> = Object.fromEntries(r.headers.map(([k, v]) => [k.toLowerCase(), v]));
  // The destination is fixed above, so the key can only go to its own endpoint.
  if (ep.key) headers.authorization = `Bearer ${ep.key}`;
  const timeout = AbortSignal.timeout(ep.timeoutMs ?? TIMEOUT_MS);
  try {
    // Not fetch: it gives up after 5 minutes without a byte, and a local model may read a long prompt for longer.
    const url = new URL(r.path, ep.base);
    const res = await new Promise<IncomingMessage>((ok, fail) => {
      (url.protocol === "https:" ? httpsRequest : httpRequest)(url, { method: r.method, headers, signal: AbortSignal.any([signal, timeout]) }, ok)
        .on("error", fail).end(Buffer.from(r.body_b64, "base64"));
    });
    const status = res.statusCode!;
    if (status >= 300 && status < 400) { // node:http never follows a redirect
      res.destroy();
      send({ t: "http_fail", req: r.req, reason: "redirect_refused" });
      return;
    }
    send({ t: "http_head", req: r.req, status, headers: Object.entries(res.headers).filter(([k]) => k !== "set-cookie").map(([k, v]) => [k, String(v)]) });
    let total = 0;
    for await (const chunk of res as AsyncIterable<Buffer>) {
      total += chunk.length;
      // Backstop for a core that stops parsing but never aborts: the shell stops reading on its own.
      if (total > MAX_RESPONSE_BYTES) {
        send({ t: "http_fail", req: r.req, reason: "response_too_large" });
        return; // leaving the loop destroys the response
      }
      for (let i = 0; i < chunk.length; i += MAX_RAW_CHUNK) {
        send({ t: "http_chunk", req: r.req, b64: chunk.subarray(i, i + MAX_RAW_CHUNK).toString("base64") });
      }
    }
    send({ t: "http_end", req: r.req });
  } catch (e) {
    const reason = signal.aborted ? "aborted" : timeout.aborted ? "timeout" : "network_error";
    send({ t: "http_fail", req: r.req, reason });
  }
}
