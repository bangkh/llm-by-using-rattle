#!/usr/bin/env bash
# Local path only: rustc on a copy of src/lib.rt with Rattle-only lines removed. Gives no Rattle verdict.
# Run from Windows: wsl.exe -d Ubuntu --exec bash core/sse/check.sh
set -euo pipefail
cd "$(dirname "$0")"
export LAB=${LAB:-/mnt/d/llm-by_using_rattle-tools}
export RUSTUP_HOME=$LAB/rustup CARGO_HOME=$LAB/cargo
export PATH=$LAB/cargo/bin:$PATH
export RUSTUP_TOOLCHAIN=${RUSTUP_TOOLCHAIN:-nightly-2026-08-15}
# Keep build output on D (C is nearly full).
mkdir -p "$LAB/tmp"
work=$(mktemp -d "$LAB/tmp/sse-check.XXXXXXXX")
trap 'chmod -R u+w -- "$work"; rm -rf -- "$work"' EXIT

# Drop: inner target attribute, #[total], #[derive(Drop)], and contract clause lines.
sed -E -e '/^#!\[targets/d' -e '/^#\[total\]$/d' -e '/^#\[derive\(Drop\)\]$/d' -e '/^ *ensures /d' src/lib.rt > "$work/sse.rs"
cp tests/host.rs "$work/main.rs"
rustc --edition=2024 -C overflow-checks=yes -C debug-assertions=yes -A dead_code "$work/main.rs" -o "$work/host" 2>&1
"$work/host" ../../fixtures/sse/basic.sse
