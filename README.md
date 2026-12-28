# llm-by_using_rattle

A personal research project. It is a multi-LLM chat platform whose protocol parsing and decision logic are being moved into a Rattle core that comes with proofs.

- Design: [docs/design.md](docs/design.md)
- Core ↔ shell protocol: [docs/core-protocol.md](docs/core-protocol.md)
- Rattle experiments and findings: [docs/spikes.md](docs/spikes.md), [experiments/rattle/](experiments/rattle/)
- Cloud verification VM: [ops/cloud/README.md](ops/cloud/README.md)

## Layout

| Path | What | Owner |
|---|---|---|
| `shell/src/` | Node shell: browser HTTP/SSE, delegated HTTPS, core process supervision | Claude |
| `shell/reference-core/` | TypeScript reference core. It is the test oracle and a stand-in until the Rattle core runs | Claude |
| `shell/tests/` | Unit, end-to-end, and core conformance tests | Claude |
| `web/` | Static UI, display only | Claude |
| `core/` | Rattle core modules: lines, base64, json, sse, provider (Codex); session, router, budget, store (Claude). `core/tests/driver.rs` is a host-only core built from them | shared |
| `experiments/rattle/` | Rattle feasibility experiments | Codex |
| `fixtures/` | Recorded provider streams used by tests | shared |
| `data/models.json` | Model list read by the core | shared |

## Run

Node 24 or later is required. There are no npm dependencies.

```
npm test                      # shell units, e2e, core conformance (reference core)
npm run fake-provider         # local fake LLM on 127.0.0.1:8090 (separate terminal)
LLM_OPENROUTER_BASE=http://127.0.0.1:8090 npm start   # UI on http://127.0.0.1:8080, no API key needed
npm start                     # real OpenRouter; needs secrets/openrouter.key
npm run local                 # models on this PC (Ollama on D:), no key, nothing leaves the PC in auto mode
```

In PowerShell, set the variable first: `$env:LLM_OPENROUTER_BASE="http://127.0.0.1:8090"; npm start`.

To use a different core, which must speak the same protocol:

```
node shell/src/main.ts --core /path/to/core --data data --models data/models.json
CORE_CMD='["/path/to/core"]' npm run test:conformance
```

The Rust core built from `core/` (rustc on contract-stripped copies, so no Rattle verdict yet) runs in WSL:

```
bash core/check.sh host          # module tests
bash core/check.sh conformance   # conformance and shell e2e on the Rust core
bash core/check.sh build         # writes $LAB/bin/llm-core (D drive)
node shell/src/main.ts --core /mnt/d/llm-by_using_rattle-tools/bin/llm-core --data data --models data/models.json
```

## Safety

- The shell binds to `127.0.0.1` only and rejects requests whose Host does not match it, which blocks DNS rebinding. Do not expose it to a network, because Rattle is not security audited.
- `secrets/` is git-ignored. Only the shell reads the API key, and the core never sees it.
