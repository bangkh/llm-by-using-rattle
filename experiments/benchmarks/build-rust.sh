#!/usr/bin/env bash
# Build the same core sources without Rattle contracts. This gives no proof verdict.
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
cd "$root"
usage() { echo "Usage: bash experiments/benchmarks/build-rust.sh OUTPUT [musl|gnu|checked]" >&2; exit 2; }
[[ $# -ge 1 && $# -le 2 ]] || usage
output=$(realpath -m "$1")
mode=${2:-musl}
case "$mode" in
  musl) flags=(--target x86_64-unknown-linux-musl -O -C strip=symbols);;
  gnu) flags=(--target x86_64-unknown-linux-gnu -O -C strip=symbols);;
  checked) flags=(-C overflow-checks=yes -C debug-assertions=yes);;
  *) usage;;
esac
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
flags+=(--edition=2024 -A dead_code -L "$work")
modules=(lines base64 json sse provider session router budget store)
for name in "${modules[@]}"; do
  # Same transformation as core/check.sh: remove contracts, not function bodies.
  sed -E '/^#!\[targets/d; /^#\[total\]$/d; /^#\[derive\(Drop\)\]$/d; /^ *ensures /d; /^ *requires /d; /^ghost /d' \
    "core/$name/src/lib.rt" > "$work/$name.rs"
  rustc "${flags[@]}" --crate-type lib "$work/$name.rs" --out-dir "$work"
  flags+=(--extern "$name=$work/lib$name.rlib")
done
if [[ "$mode" == checked ]]; then
  # Keep compile and test outcomes separate for mutation experiments.
  mkdir -p "$output"
  for test in host state; do
    rustc "${flags[@]}" --test "core/tests/$test.rs" -o "$output/$test"
  done
  rustc "${flags[@]}" core/app/src/main.rs -o "$output/core"
else
  rustc "${flags[@]}" core/app/src/main.rs -o "$work/core"
  install -Dm755 "$work/core" "$output"
  echo "Built contract-stripped $mode Rust core: $output"
fi
