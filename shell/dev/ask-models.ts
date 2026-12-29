// Asks each Ollama model the same questions and saves the answers with their timings.
// Usage: node shell/dev/ask-models.ts <out.json> <model>...   (Ollama must be running, for example by npm run local)
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const [out, ...models] = process.argv.slice(2);
if (!out || !models.length) throw new Error("Usage: ask-models.ts <out.json> <model>...");
const questions: { id: string; q: string; match?: string }[] =
  JSON.parse(readFileSync(resolve(import.meta.dirname, "../../fixtures/korean-questions.json"), "utf8"));
const call = async (body: object) => {
  const r = await fetch("http://127.0.0.1:11434/api/chat", { method: "POST", body: JSON.stringify({ stream: false, ...body }) });
  if (!r.ok) throw new Error(`Ollama ${r.status}: ${await r.text()}`);
  return r.json();
};
const results = [];
for (const model of models) {
  await call({ model, messages: [] }); // loads the model, so no answer's time includes it
  for (const { id, q, match } of questions) {
    const r = await call({ model, options: { temperature: 0, seed: 1, num_predict: 600 }, messages: [
      { role: "system", content: "You are a helpful assistant. Answer in the user's language." }, // as core/app
      { role: "user", content: q }] });
    const answer: string = r.message.content;
    results.push({ model, id, auto: match ? new RegExp(match).test(answer) : null, cut: r.done_reason === "length",
      first_s: r.prompt_eval_duration / 1e9, total_s: (r.prompt_eval_duration + r.eval_duration) / 1e9,
      tokens: r.eval_count, tokens_per_s: r.eval_count / (r.eval_duration / 1e9), answer });
    writeFileSync(out, JSON.stringify(results, null, 1));
    console.log(model, id, results.at(-1)!.auto, results.at(-1)!.total_s.toFixed(1) + "s");
  }
  await call({ model, messages: [], keep_alive: 0 });
}
