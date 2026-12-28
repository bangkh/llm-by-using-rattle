// npm run local: runs the models of this PC (Ollama, loopback only) and the shell. Ctrl+C stops both.
// OLLAMA_EXE and OLLAMA_MODELS override the D: drive paths. Arguments go to the shell.
import { spawn } from "node:child_process";
import { resolve } from "node:path";

const url = "http://127.0.0.1:11434";
const up = () => fetch(url).then(r => r.ok, () => false);
const models = process.env.OLLAMA_MODELS ?? "D:\\llm-by_using_rattle-tools\\ollama-models";
// An Ollama that already runs is used as it is, and left running.
const ollama = await up() ? undefined : spawn(process.env.OLLAMA_EXE ?? "D:\\llm-by_using_rattle-tools\\ollama\\ollama.exe", ["serve"], {
  stdio: "ignore",
  // One model at a time: this PC has 8 GB of memory. 4096 matches context_window in data/models.json.
  env: { ...process.env, USERPROFILE: models, HOME: models, OLLAMA_MODELS: models, OLLAMA_HOST: "127.0.0.1:11434",
    OLLAMA_CONTEXT_LENGTH: "4096", OLLAMA_NUM_PARALLEL: "1", OLLAMA_MAX_LOADED_MODELS: "1", OLLAMA_NO_CLOUD: "1" },
});
ollama?.on("error", e => { console.error(`[local] cannot start Ollama: ${e.message}`); process.exit(1); });
for (let i = 0; !await up(); i++) {
  if (i === 60) { console.error("[local] Ollama did not start in 30 s"); ollama?.kill(); process.exit(1); }
  await new Promise(r => setTimeout(r, 500));
}
const shell = spawn(process.execPath, [resolve(import.meta.dirname, "../src/main.ts"), ...process.argv.slice(2)], { stdio: "inherit" });
shell.on("exit", code => { ollama?.kill(); process.exit(code ?? 0); });
process.on("SIGINT", () => {}); // the shell gets Ctrl+C too, and its exit ends this
process.on("SIGTERM", () => shell.kill());
