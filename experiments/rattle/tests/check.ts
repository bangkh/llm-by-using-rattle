import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { policy } from "../bridge.ts";

const work = process.argv[2];
const ref = resolve(process.env.RATTLE_SRC!, "rattle/reference");
const project = JSON.parse(readFileSync(resolve(ref, "antt-project.json"), "utf8"));
for (const [key, path] of Object.entries<string>(project.mounts)) {
  project.mounts[key] = resolve(ref, path);
}
project.name = "Lab";
project.mounts.Policy = resolve(work, "policy");
mkdirSync(resolve(work, "policy/src"), { recursive: true });
mkdirSync(resolve(work, "src"));
copyFileSync("specs/Lib.antt", resolve(work, "policy/src/Lib.antt"));
copyFileSync("tests/Laws.antt", resolve(work, "src/Lib.antt"));
writeFileSync(resolve(work, "antt-project.json"), JSON.stringify(project));
// A mounted project needs its own project file.
writeFileSync(resolve(work, "policy/antt-project.json"),
  JSON.stringify({ ...project, name: "Policy", mounts: { ...project.mounts, Policy: "." } }));

function antt(...args: string[]) {
  return execFileSync("antt", args, { cwd: work, encoding: "utf8", timeout: 180000,
    stdio: ["ignore", "pipe", "inherit"] }).trim();
}
console.log(antt("check", "--no-cache", "-j", "1", "src"));
console.log("AnTT checked the independent policy laws");

const api = policy(resolve(work, "host-policy"));
const samples = [[1, 1, 1], [1, 2000, 500], [2, 2000, 500], [3, 2000, 500]];
const values = samples.map(([m, p, o]) => `quote ${m} ${p} ${o}`);
const src = resolve(work, "src/Lib.antt");
writeFileSync(src, `from Policy use quote
from Prim.Native.Nat use ℕ
pub prices : ℕ × ℕ × ℕ × ℕ
prices = (${values.join(", ")})
`);
const prices = antt("nf", "src/Lib.antt", "prices");
const results = await Promise.all(samples.map(([m, p, o]) => api.plan(m, 0, 7, p, o, 20000, 0)));
assert.equal(prices.replaceAll(" ", ""), "(" + results.map(x => x.hold).join(",") + ")");
console.log("AnTT prices matched the host process", prices);

// Use the upstream standard library for standalone specs, without generated targets.
const libraries = ["lines", "base64", "json", "sse", "provider", "session", "router", "budget", "store"].map(name => "../../core/" + name);
for (const dir of libraries) {
  copyFileSync(dir + "/specs/Lib.antt", src);
  antt("check", "--no-cache", "-j", "1", "src");
  console.log("AnTT checked", dir);
}

// Invoke the upstream grammar, including its separate function body parser.
const grammar = readFileSync("tests/Grammar.antt", "utf8");
for (const name of ["negative control", "src/policy.rt", "src/main.rs", "src/transport.rs", ...libraries.map(d => d + "/src/lib.rt")]) {
  const invalid = name === "negative control";
  const bytes = invalid ? Buffer.from("fn main() { let x = ; }") : readFileSync(name);
  writeFileSync(src, `from std.List use [], ◌∷◌
from Prim.Native.Nat use ℕ
${grammar}
pub parsed : Bool
parsed = parses [ ${bytes.join(", ")} ]
`);
  const result = antt("nf", "-j", "1", "--step-limit", "2000000000", "--memory-limit", "2GiB", "src/Lib.antt", "parsed");
  assert.equal(result, invalid ? "false" : "true", name);
  console.log("Rattle grammar", name, result);
}
