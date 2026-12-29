// Usage: node shell/src/main.ts [--port 8080] [--core <program> [core args...]]
// Without --core, runs the TypeScript reference core. The Rattle core replaces it with the same protocol.
import { readFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { Core } from "./core.ts";
import { createShellServer } from "./server.ts";
import { lockData } from "./lock.ts";
import { overrideBase, type Endpoints } from "./provider.ts";

const root = resolve(import.meta.dirname, "../..");
const argv = process.argv.slice(2);
let port = 8080;
let coreCmd = process.execPath;
let coreArgs = [resolve(root, "shell/reference-core/main.ts"), "--data", resolve(root, "data"), "--models", resolve(root, "data/models.json")];
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === "--port") port = Number(argv[++i]);
  else if (argv[i] === "--core") { coreCmd = argv[i + 1]; coreArgs = argv.slice(i + 2); break; }
  else throw new Error(`Unknown argument ${argv[i]}`);
}
if (!coreArgs.includes("--data")) throw new Error("The core needs --data <folder>");
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Bad port");

function key(file: string) {
  const p = resolve(root, "secrets", file);
  return existsSync(p) ? readFileSync(p, "utf8").trim() : undefined;
}

// Base URLs may be overridden only with loopback fakes, and then no key is sent (see overrideBase).
const openrouterOverride = overrideBase(process.env.LLM_OPENROUTER_BASE);
const endpoints: Endpoints = {
  openrouter: openrouterOverride
    ? { base: openrouterOverride, paths: ["/api/v1/chat/completions"] }
    : { base: "https://openrouter.ai", paths: ["/api/v1/chat/completions"], key: key("openrouter.key") },
  ollama: { base: overrideBase(process.env.LLM_OLLAMA_BASE) ?? "http://127.0.0.1:11434", paths: ["/v1/chat/completions"],
    // A CPU model writes a few tokens per second, so 2048 tokens can take over ten minutes.
    timeoutMs: 1_200_000 },
};
if (openrouterOverride) console.error(`[shell] OpenRouter replaced by local fake ${openrouterOverride}; no key sent`);
else if (!endpoints.openrouter.key) console.error("[shell] secrets/openrouter.key not found: OpenRouter models will fail with 401");

await lockData(coreArgs[coreArgs.indexOf("--data") + 1]).catch(e => { console.error(`[shell] ${e.message}`); process.exit(1); });
const core = new Core(coreCmd, coreArgs);
core.on("ready", models => console.error(`[shell] core ready, ${models.length} models`));
core.start();

const server = createShellServer({ core, endpoints, webRoot: resolve(root, "web") });
server.listen(port, "127.0.0.1", () => console.error(`[shell] http://127.0.0.1:${port}`));

const stop = () => { core.stop(); server.close(); process.exit(0); };
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
