import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import type { Core } from "./core.ts";
import type { CoreMessage } from "./protocol.ts";
import { perform, type Endpoints, type HttpRequest } from "./provider.ts";

// MAX_TEXT UTF-16 units take up to 6 bytes each in JSON.
const MAX_REQUEST_BODY = 256 * 1024;
const MAX_TEXT = 32 * 1024;
const QUERY_TIMEOUT_MS = 5000;
const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".ico": "image/x-icon",
};

type Chat = { res: ServerResponse; models: number; done: Set<string> };

// Resolves a URL path inside root, or null when it would escape root.
export function safePath(root: string, urlPath: string): string | null {
  let p: string;
  try { p = decodeURIComponent(urlPath); } catch { return null; }
  // Backslash is a separator on Windows only; refuse it everywhere so both platforms agree.
  if (p.includes("\0") || p.includes("\\")) return null;
  if (p.endsWith("/")) p += "index.html";
  const full = resolve(root, "." + p);
  return full.startsWith(resolve(root) + sep) ? full : null;
}

export function createShellServer(opts: { core: Core; endpoints: Endpoints; webRoot: string }) {
  const { core, endpoints, webRoot } = opts;
  const chats = new Map<string, Chat>();
  const queries = new Map<string, (m: CoreMessage) => void>();
  const inflight = new Map<string, AbortController>();

  const sendCore = (m: { t: string }) => core.send(m);
  const sendResponse = (m: { t: string }) => { core.send(m, true); };

  core.on("message", (m: CoreMessage) => {
    switch (m.t) {
      case "http_request": {
        const ac = new AbortController();
        inflight.set(m.req, ac);
        perform(m as HttpRequest, endpoints, sendResponse, ac.signal).finally(() => inflight.delete(m.req));
        return;
      }
      case "http_abort": inflight.get(m.req)?.abort(); return;
      case "result": {
        const q = queries.get(m.id);
        if (q) { queries.delete(m.id); q(m); }
        return;
      }
      case "error": {
        if (!m.id) return;
        const q = queries.get(m.id);
        if (q) { queries.delete(m.id); q(m); return; }
        const c = chats.get(m.id);
        if (!c) return;
        event(c, m);
        // An error without a model ends the whole request.
        if (!m.model) endChat(m.id);
        else finishModel(m.id, m.model);
        return;
      }
      case "accepted": case "route": case "delta": {
        const c = chats.get(m.id);
        if (c) event(c, m);
        return;
      }
      case "done": {
        const c = chats.get(m.id);
        if (!c) return;
        event(c, m);
        finishModel(m.id, m.model);
        return;
      }
    }
  });

  core.on("down", (reason: string) => {
    console.error(`[shell] core down: ${reason} (restarts=${core.restarts})`);
    for (const ac of inflight.values()) ac.abort();
    for (const [id, c] of chats) {
      event(c, { t: "error", id, code: "core_restarted", message: "core stopped" });
      endChat(id);
    }
    for (const [id, q] of queries) { queries.delete(id); q({ t: "error", id, code: "core_restarted", message: "core stopped" }); }
  });
  core.on("protocol_error", (why: string) => console.error(`[shell] core protocol error: ${why}`));

  function event(c: Chat, m: object) {
    c.res.write(`data: ${JSON.stringify(m)}\n\n`);
  }
  function finishModel(id: string, model: string) {
    const c = chats.get(id);
    if (!c) return;
    // "auto" is answered under the routed model name, so count distinct finished models.
    c.done.add(model);
    if (c.done.size >= c.models) endChat(id);
  }
  function endChat(id: string) {
    const c = chats.get(id);
    if (!c) return;
    chats.delete(id);
    c.res.end();
  }

  function query(msg: { t: string; id: string }): Promise<CoreMessage> {
    return new Promise(resolveQ => {
      if (!sendCore(msg)) { resolveQ({ t: "error", id: msg.id, code: "core_unavailable", message: "core not ready" }); return; }
      const timer = setTimeout(() => {
        queries.delete(msg.id);
        resolveQ({ t: "error", id: msg.id, code: "core_timeout", message: "no answer" });
      }, QUERY_TIMEOUT_MS);
      queries.set(msg.id, m => { clearTimeout(timer); resolveQ(m); });
    });
  }

  async function body(req: IncomingMessage): Promise<any> {
    let size = 0;
    const parts: Buffer[] = [];
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_REQUEST_BODY) throw new Error("too_large");
      parts.push(chunk);
    }
    return JSON.parse(Buffer.concat(parts).toString("utf8"));
  }

  function json(res: ServerResponse, status: number, data: unknown) {
    res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(data));
  }

  async function answer(res: ServerResponse, msg: { t: string; id: string }) {
    const m = await query(msg);
    if (m.t === "result") json(res, 200, m.data);
    else json(res, m.t === "error" && m.code.startsWith("core_") ? 503 : 400, m);
  }

  const server = createServer(async (req, res) => {
    const port = (server.address() as AddressInfo).port;
    const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
    // DNS rebinding guard: a page on another site must not reach this server through a renamed host.
    if (!allowedHosts.has(req.headers.host ?? "")) { res.writeHead(421); res.end(); return; }
    try {
      // Origin-form only. Prefixing keeps "//host" from being read as another authority.
      const target = req.url ?? "/";
      if (!target.startsWith("/")) { res.writeHead(400); res.end(); return; }
      const url = new URL("http://localhost" + target);
      const path = url.pathname;
      if (path.startsWith("/api/")) {
        // Cross-site pages can send simple POSTs; require our own origin and a JSON content type.
        const origin = req.headers.origin;
        if (req.method !== "GET" && origin !== undefined && !allowedHosts.has(origin.replace(/^http:\/\//, ""))) {
          json(res, 403, { code: "bad_origin" }); return;
        }
        if (req.method === "GET" && path === "/api/models") {
          json(res, 200, { models: core.models, ready: core.isReady, restarts: core.restarts }); return;
        }
        if (req.method === "GET" && path === "/api/conversations") {
          await answer(res, { t: "list_conversations", id: randomUUID() }); return;
        }
        const conv = /^\/api\/conversations\/([A-Za-z0-9_-]{1,64})$/.exec(path)?.[1];
        if (conv && req.method === "GET") { await answer(res, { t: "get_conversation", id: randomUUID(), conv }); return; }
        if (conv && req.method === "DELETE") { await answer(res, { t: "delete_conversation", id: randomUUID(), conv }); return; }
        if (req.method === "POST" && path === "/api/chat") {
          if (!(req.headers["content-type"] ?? "").startsWith("application/json")) { json(res, 415, { code: "json_required" }); return; }
          let b: any;
          try { b = await body(req); } catch { json(res, 400, { code: "bad_body" }); return; }
          const models = b?.models;
          if (typeof b?.text === "string" && b.text.length > MAX_TEXT) { json(res, 400, { code: "text_too_long" }); return; }
          if (typeof b?.text !== "string" || b.text.length === 0 ||
              !(b.conv === null || b.conv === undefined || typeof b.conv === "string") ||
              !Array.isArray(models) || models.length < 1 || models.length > 3 ||
              !models.every((m: unknown) => typeof m === "string") || new Set(models).size !== models.length ||
              (models.includes("auto") && models.length !== 1)) {
            json(res, 400, { code: "bad_request" }); return;
          }
          const id = randomUUID();
          if (!sendCore({ t: "chat", id, conv: b.conv ?? null, models, text: b.text })) {
            json(res, 503, { code: "core_unavailable" }); return;
          }
          res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
          chats.set(id, { res, models: models.length, done: new Set() });
          res.on("close", () => {
            if (chats.has(id)) { chats.delete(id); sendCore({ t: "cancel", id }); }
          });
          return;
        }
        json(res, 404, { code: "not_found" });
        return;
      }
      if (req.method !== "GET") { res.writeHead(405); res.end(); return; }
      const file = safePath(webRoot, path);
      if (!file) { res.writeHead(400); res.end(); return; }
      const data = await readFile(file).catch(() => null);
      if (!data) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, {
        "content-type": TYPES[extname(file)] ?? "application/octet-stream",
        "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'",
        "x-content-type-options": "nosniff",
      });
      res.end(data);
    } catch (e) {
      console.error("[shell] request failed", e);
      if (!res.headersSent) json(res, 500, { code: "internal" });
      else res.end();
    }
  });
  return server;
}
