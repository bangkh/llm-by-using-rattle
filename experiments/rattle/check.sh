#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
export LAB=${LAB:-/mnt/d/llm-by_using_rattle-tools}
export RATTLE_SRC=${RATTLE_SRC:-$HOME/.local/share/llm-by_using_rattle/3237c149}
export RUSTUP_HOME=$LAB/rustup CARGO_HOME=$LAB/cargo BAZELISK_HOME=$LAB/bazelisk
export PATH=$LAB/bin:$LAB/cargo/bin:$LAB/target/release:$PATH
export RUSTUP_TOOLCHAIN=nightly-2026-08-15
export USE_BAZEL_VERSION=9.3.1
work=$(mktemp -d /tmp/llm-rattle.XXXXXXXX)
trap 'rm -r -- "$work"' EXIT

case ${1:-check} in
  check|smoke)
    # Host-only test copy. rustc cannot check Rattle contracts.
    cp src/main.rs src/transport.rs "$work/"
    sed -e '/^#\[total\]$/d' -e '/^    ensures /d' src/policy.rt > "$work/policy.rs"
    rustc --edition=2024 -C overflow-checks=yes "$work/main.rs" -o "$work/host-policy"
    echo 'Host smoke test (rustc, no Rattle verdict)'
    node tests/bridge.test.ts "$work/host-policy"
    if [[ ${1:-check} == check ]]; then node tests/check.ts "$work"; fi
    ;;
  analyze|full)
    cp -r BUILD.bazel MODULE.bazel src specs proofs "$work/"
    ln -s "$RATTLE_SRC" "$work/upstream"
    root=$PWD
    cd "$work"
    if [[ $1 == analyze ]]; then
      bazel --batch build --repository_cache="$LAB/bazel-repos/v1" --nobuild //:llm_policy
    else
      test -x "$RATTLE_SRC/rattle/build/rattle" || { echo 'Missing bootstrapped Rattle compiler' >&2; exit 1; }
      bazel --batch build --repository_cache="$LAB/bazel-repos/v1" //:llm_policy
      node "$root/tests/bridge.test.ts" "$work/bazel-bin/llm_policy"
    fi
    ;;
  *) echo 'Expected check, smoke, analyze or full' >&2; exit 2 ;;
esac
