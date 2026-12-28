#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
export LAB=${LAB:-/mnt/d/llm-by_using_rattle-tools}
if [[ -n ${WSL_DISTRO_NAME:-} ]]; then
  mountpoint -q /mnt/d && [[ $(realpath -m "$LAB") == /mnt/d/* ]] || {
    echo 'WSL needs a mounted D: drive and LAB under /mnt/d.' >&2
    exit 2
  }
fi
# The existing WSL checkout is input only.
export RATTLE_SRC=${RATTLE_SRC:-$HOME/.local/share/llm-by_using_rattle/3237c149}
export RUSTUP_HOME=$LAB/rustup CARGO_HOME=$LAB/cargo BAZELISK_HOME=$LAB/bazelisk
export CARGO_TARGET_DIR=$LAB/target XDG_CACHE_HOME=$LAB/cache
export TMPDIR=$LAB/tmp TMP=$LAB/tmp TEMP=$LAB/tmp
mkdir -p "$TMPDIR"
export PATH=$LAB/bin:$LAB/cargo/bin:$LAB/target/release:$PATH
export RUSTUP_TOOLCHAIN=nightly-2026-08-15
export USE_BAZEL_VERSION=9.3.1
work=$(mktemp -d "$TMPDIR/llm-rattle.XXXXXXXX")
trap 'chmod -R u+w -- "$work"; rm -rf -- "$work"' EXIT
export ANTT_CACHE_DIR=$work/antt-cache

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
    mkdir "$work/module"
    cp -r BUILD.bazel MODULE.bazel src specs proofs "$work/module/"
    ln -s "$RATTLE_SRC" "$work/module/upstream"
    root=$PWD
    cd "$work/module"
    args=(--repository_cache="$LAB/bazel-repos/v1" --disk_cache="$LAB/bazel-disk")
    if [[ $1 == analyze ]]; then
      args+=(--nobuild)
    elif [[ ! -x $RATTLE_SRC/rattle/build/rattle ]]; then
      echo 'Missing bootstrapped Rattle compiler' >&2
      exit 1
    fi
    bazel --batch --output_user_root="$LAB/bazel-root" --output_base="$work/bazel-out-base" \
      --host_jvm_args="-Djava.io.tmpdir=$TMPDIR" build "${args[@]}" //:llm_policy
    if [[ $1 == full ]]; then
      node "$root/tests/bridge.test.ts" "$PWD/bazel-bin/llm_policy"
    fi
    ;;
  *) echo 'Expected check, smoke, analyze or full' >&2; exit 2 ;;
esac
