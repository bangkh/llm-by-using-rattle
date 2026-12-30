# llm-by_using_rattle

A personal research project. It is a multi-LLM chat platform whose protocol parsing and decision logic are being moved into a Rattle core that comes with proofs.

- Design: [docs/design.md](docs/design.md)
- Core ↔ shell protocol: [docs/core-protocol.md](docs/core-protocol.md)
- Rattle experiments and findings: [docs/spikes.md](docs/spikes.md), [experiments/rattle/](experiments/rattle/)
- [Rattle analysis (Korean)](docs/rattle-analysis.ko.md) covers proof scope, benchmarks, and [reproducible usage accounting differences](shell/dev/compare-usage.mjs).
- Cloud verification VM: [ops/cloud/README.md](ops/cloud/README.md)

## Layout

| Path | What | Owner |
|---|---|---|
| `shell/src/` | Node shell: browser HTTP/SSE, delegated HTTPS, core process supervision | Claude |
| `shell/reference-core/` | TypeScript reference core. It is the test oracle and a stand-in until the Rattle core runs | Claude |
| `shell/tests/` | Unit, end-to-end, and core conformance tests | Claude |
| `web/` | Static UI, display only | Claude |
| `core/` | Rattle core modules: lines, base64, json, sse, provider (Codex); session, router, budget, store (Claude). `core/app` is the core program built from them. Rattle proves memory bounds, integer overflow and the written contracts of the modules; what the program does as a whole is only tested ([details](docs/design.md)) | shared |
| `experiments/rattle/` | Rattle feasibility experiments | Codex |
| `fixtures/` | Recorded provider streams used by tests | shared |
| `data/models.json` | Model list read by the core | shared |

## Run

Node 24 or later is required. There are no npm dependencies.

```
npm test                      # shell units, e2e, core conformance (reference core)
npm run fake-provider         # local fake LLM on 127.0.0.1:8090 (separate terminal)
LLM_OPENROUTER_BASE=http://127.0.0.1:8090 LLM_OLLAMA_BASE=http://127.0.0.1:8090 npm start   # UI on http://127.0.0.1:8080, no API key needed
npm start                     # real OpenRouter; needs secrets/openrouter.key. Auto mode picks the Ollama models, so start Ollama or pick a model
npm run local                 # models on this PC (Ollama on D:), no key, nothing leaves the PC in auto mode
npm run local:rattle          # the same on the Rattle core, which runs in WSL and needs more memory
```

In PowerShell, set the variables first: `$env:LLM_OPENROUTER_BASE="http://127.0.0.1:8090"; $env:LLM_OLLAMA_BASE=$env:LLM_OPENROUTER_BASE; npm start`.

Only `local:rattle` uses the Rattle core. The other commands use the TypeScript core, because the Rattle program runs only on Linux and WSL takes memory that a local model needs on an 8 GB PC: the first word took about three times longer. `local:rattle` also serves OpenRouter models when the key file exists.

[docs/comparison.md](docs/comparison.md) compares the Rattle core with plain Rust and TypeScript.

To use a different core, which must speak the same protocol:

```
node shell/src/main.ts --core /path/to/core --data data --models data/models.json
CORE_CMD='["/path/to/core"]' npm run test:conformance
```

`npm run local:rattle` runs `llm-core-rattle` in WSL Ubuntu, from `D:\llm-by_using_rattle-tools\bin`. The shell, the API key and Ollama stay on Windows, and the core only sees its pipe and `data/`. `core/check.sh full` builds that file on a machine with 16 GB or more. The two cores keep separate logs in `data/`, so conversations do not carry over. Spending does: each core adds what the other one spent in that folder. Only one shell can use a folder at a time.

Without the Rattle compiler, rustc can build contract-stripped copies of `core/` for quick tests in WSL. That build has no verdict:

```
bash core/check.sh host          # module tests
bash core/check.sh conformance   # conformance and shell e2e on the Rust core
bash core/check.sh build         # writes $LAB/bin/llm-core (D drive)
node shell/src/main.ts --core /mnt/d/llm-by_using_rattle-tools/bin/llm-core --data data --models data/models.json
```

## Safety

- The shell binds to `127.0.0.1` only and rejects requests whose Host does not match it, which blocks DNS rebinding. Do not expose it to a network, because Rattle is not security audited.
- `secrets/` is git-ignored. Only the shell reads the API key, and it never sends the key to the core. This is not a sandbox: the core runs as the same user.
