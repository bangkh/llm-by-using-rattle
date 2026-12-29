#!/usr/bin/env python3
"""Reconstructed mutation experiment, not a claim about the historical exact patches."""
import argparse
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[2]
# Each edit must match exactly once; a changed upstream source fails closed.
MUTATIONS = [
    ("store-overflow", "store", "b = (b + a) % 65521;", "b = b + a;"),
    ("base64-early-end", "base64", "if left <= 3 { break; }", "if left <= 4 { break; }"),
    ("base64-wrong-digit", "base64", "else if b == 43 { 62 }", "else if b == 43 { 63 }"),
    ("json-input-limit", "json", "if s.len() > MAX_INPUT { return Err(()); }", "if s.len() > MAX_INPUT + 1 { return Err(()); }"),
    ("json-out-of-bounds", "json", "skip(s, i);\n    if *i >= s.len() { return Err(()); }", "skip(s, i);\n    if *i > s.len() { return Err(()); }"),
    ("sse-empty-line", "sse", "if line.len() == 0 {\n        0", "if line.len() == 0 && line[0] == 0 {\n        0"),
    ("session-skip", "session", "if self.open[i].req.as_str() == req {\n                return Some(i);\n            }\n            i += 1;", "if self.open[i].req.as_str() == req {\n                return Some(i);\n            }\n            i += 2;"),
    ("session-wrong-field", "session", "if self.open[i].req.as_str() == req {", "if self.open[i].id.as_str() == req {"),
    ("session-invert", "session", "if self.open[i].req.as_str() == req {", "if self.open[i].req.as_str() != req {"),
    ("router-lowercase", "router", "if b >= 65 && b <= 90 { b + 32 }", "if b >= 65 && b <= 90 { b + 33 }"),
]


def run(cmd, cwd, log, timeout, env=None):
    with log.open("w") as out:
        try:
            p = subprocess.Popen(cmd, cwd=cwd, env=env, stdout=out, stderr=subprocess.STDOUT, start_new_session=True)
        except OSError as exc:
            out.write(str(exc) + "\n")
            return "unavailable"
        try:
            return "pass" if p.wait(timeout=timeout) == 0 else "failed"
        except subprocess.TimeoutExpired:
            os.killpg(p.pid, signal.SIGKILL)
            p.wait()
            return "timeout"


def mutate(root, case):
    name, module, old, new = case
    path = root / "core" / module / "src/lib.rt"
    text = path.read_text()
    if text.count(old) != 1:
        raise ValueError(f"{name}: expected exactly one source match")
    path.write_text(text.replace(old, new, 1))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", required=True, type=Path, help="new directory for logs and results.json")
    parser.add_argument("--case", action="append", choices=[x[0] for x in MUTATIONS], help="repeat to select cases")
    parser.add_argument("--proof", action="store_true", help="also build Rattle targets (requires prepared compiler)")
    parser.add_argument("--timeout", type=int, default=1800, help="seconds per individual command")
    args = parser.parse_args()
    if args.timeout < 1:
        parser.error("--timeout must be positive")
    out = args.out.resolve()
    lab = Path(os.environ.get("LAB", Path.home() / "rattle-tools")).resolve()
    upstream = Path(os.environ.get("RATTLE_SRC", Path.home() / "rattle-work/upstream")).resolve()
    env = os.environ.copy()
    env["PATH"] = f"{lab}/bin:{lab}/cargo/bin:{lab}/target/release:" + env.get("PATH", "")
    for key, directory in (("RUSTUP_HOME", "rustup"), ("CARGO_HOME", "cargo")):
        if (lab / directory).is_dir():
            env.setdefault(key, str(lab / directory))
    env["USE_BAZEL_VERSION"] = "9.3.1"
    env["BAZELISK_HOME"] = str(lab / "bazelisk")
    if args.proof and (not (upstream / "rattle/build/rattle").is_file() or not shutil.which("bazel", path=env["PATH"])):
        parser.error("--proof needs a bootstrapped RATTLE_SRC and bazel on PATH or LAB/bin")
    if not shutil.which("rustc", path=env["PATH"]) or not shutil.which("node", path=env["PATH"]):
        parser.error("rustc and Node 24+ are required")
    out.mkdir(parents=True, exist_ok=False)
    results = []

    def save():
        (out / "results.json").write_text(json.dumps(results, indent=2) + "\n")

    for case in [None] + [c for c in MUTATIONS if not args.case or c[0] in args.case]:
        name = case[0] if case else "baseline"
        logs = out / name
        logs.mkdir()
        # Do not copy credentials, data logs, or .git, and never write to the original source.
        with tempfile.TemporaryDirectory(prefix="rattle-mutation-") as tmp:
            work = Path(tmp)
            for folder in ("core", "shell", "fixtures", "web"):
                shutil.copytree(ROOT / folder, work / folder, ignore=shutil.ignore_patterns("upstream", "bazel-*", "__pycache__"))
            shutil.copy2(ROOT / "package.json", work)
            (work / "experiments/benchmarks").mkdir(parents=True)
            shutil.copy2(ROOT / "experiments/benchmarks/build-rust.sh", work / "experiments/benchmarks/")
            if case:
                mutate(work, case)
            # App/test compile and actual test runs are distinct outcomes.
            bins = work / "bin"
            row = {"case": name, "rust_compile": run(["bash", "experiments/benchmarks/build-rust.sh", str(bins), "checked"], work, logs / "rust-compile.log", args.timeout, env)}
            if row["rust_compile"] == "pass":
                host = run([str(bins / "host")], work / "core", logs / "host.log", args.timeout, env)
                state = run([str(bins / "state")], work / "core", logs / "state.log", args.timeout, env)
                row["host_tests"], row["state_tests"] = host, state
                core_env = env | {"CORE_CMD": json.dumps([str(bins / "core")]), "LLM_TMP": str(work / "test-data")}
                row["protocol_tests"] = run(["node", "--test", "--test-force-exit", "shell/tests/conformance.test.ts"], work, logs / "protocol.log", args.timeout, core_env)
            if args.proof:
                (work / "core/upstream").symlink_to(upstream, target_is_directory=True)
                target = f"//{case[1]}:{case[1]}" if case else "//app:llm_core"
                row["rattle_build"] = run(["bazel", "--batch", f"--output_user_root={lab}/bazel-root",
                    f"--output_base={work}/bazel-output", "build", f"--repository_cache={lab}/bazel-repos/v1",
                    f"--disk_cache={lab}/bazel-disk", target], work / "core", logs / "rattle.log", args.timeout, env)
            results.append(row)
            save()
            print(json.dumps(row), flush=True)
            if case is None and any(v != "pass" for k, v in row.items() if k != "case"):
                raise SystemExit("Baseline failed; see logs. Mutants would not be interpretable.")


if __name__ == "__main__":
    main()
