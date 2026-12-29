import { createHash } from "node:crypto";
import { createServer, type Server } from "node:net";
import { resolve } from "node:path";

// One shell per data folder: two cores on one log would charge each other's open requests.
// The lock is a named pipe (Windows) or an abstract socket (Linux), so the OS frees it even after a crash.
// shortcut: a shell on Windows and one inside WSL do not see each other's lock; use a lock file if both are ever run.
export function lockData(dir: string): Promise<Server> {
  const full = resolve(dir);
  const name = "llm-rattle-" + createHash("sha256").update(process.platform === "win32" ? full.toLowerCase() : full).digest("hex").slice(0, 32);
  return new Promise((ok, fail) => {
    const server = createServer(s => s.destroy());
    server.once("error", (e: NodeJS.ErrnoException) =>
      fail(e.code === "EADDRINUSE" ? new Error(`Another shell already uses ${full}`) : e));
    server.listen(process.platform === "win32" ? "\\\\.\\pipe\\" + name : "\0" + name, () => ok(server));
  });
}
