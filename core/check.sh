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
export PATH=$LAB/bin:$CARGO_HOME/bin:$LAB/target/release:$PATH
export RUSTUP_TOOLCHAIN=${RUSTUP_TOOLCHAIN:-nightly-2026-08-15}
export USE_BAZEL_VERSION=9.3.1
work=$(mktemp -d "$TMPDIR/llm-core.XXXXXXXX")
trap 'chmod -R u+w -- "$work"; rm -rf -- "$work"' EXIT
export LLM_TMP=$work ANTT_CACHE_DIR=$work/antt-cache
modules=(lines base64 json sse provider session router budget store)

case ${1:-host} in
  host|conformance|build)
    echo 'Local rustc build, contracts excluded. No Rattle verdict.'
    flags=(--edition=2024 -C overflow-checks=yes -C debug-assertions=yes -A dead_code -L "$work")
    for name in "${modules[@]}"; do
      sed -E '/^#!\[targets/d; /^#\[total\]$/d; /^#\[derive\(Drop\)\]$/d; /^ *ensures /d; /^ *requires /d; /^ghost /d' \
        "$name/src/lib.rt" > "$work/$name.rs"
      rustc "${flags[@]}" --crate-type lib "$work/$name.rs" --out-dir "$work"
      flags+=(--extern "$name=$work/lib$name.rlib")
    done
    if [[ ${1:-host} == host ]]; then
      for t in host state; do
        cp "tests/$t.rs" "$work/main.rs"
        rustc "${flags[@]}" --test "$work/main.rs" -o "$work/$t"
        "$work/$t"
      done
    else
      cp app/src/main.rs "$work/main.rs"
      rustc "${flags[@]}" "$work/main.rs" -o "$work/core"
      if [[ $1 == build ]]; then
        # For the real shell: node shell/src/main.ts --core "$LAB/bin/llm-core" (run in WSL).
        install -Dm755 "$work/core" "$LAB/bin/llm-core"
        echo "Built $LAB/bin/llm-core"
      else
        export CORE_CMD="[\"$work/core\"]"
        # Conformance, plus the shell end-to-end tests (fake provider, browser API) on this core.
        node --test ../shell/tests/conformance.test.ts ../shell/tests/shell.test.ts
      fi
    fi
    ;;
  analyze|full)
    root=$PWD
    mkdir "$work/module"
    cp -r MODULE.bazel app "${modules[@]}" "$work/module/"
    ln -s "$RATTLE_SRC" "$work/module/upstream"
    cd "$work/module"
    args=(--repository_cache="$LAB/bazel-repos/v1")
    if [[ $1 == analyze ]]; then
      args+=(--nobuild)
    elif [[ ! -x $RATTLE_SRC/rattle/build/rattle ]]; then
      echo 'Missing bootstrapped Rattle compiler' >&2
      exit 1
    fi
    # The disk cache keeps the checked logic and library proofs between runs and modules.
    args+=(--disk_cache="$LAB/bazel-disk")
    start=(bazel --batch --output_user_root="$LAB/bazel-root" --output_base="$work/bazel-out-base"
      --host_jvm_args="-Djava.io.tmpdir=$TMPDIR")
    if [[ $1 == full ]]; then
      # A trial of each module lists its open goals. It gives no verdict, so a failure here is only recorded.
      mkdir -p "$LAB/logs/goals"
      for name in "${modules[@]}"; do
        code=0
        "${start[@]}" run "${args[@]}" "//$name:$name.dev" > "$LAB/logs/goals/$name.log" 2>&1 || code=$?
        echo "GOALS $name exit=$code open=$(grep -c '^    goal' "$LAB/logs/goals/$name.log" || true)"
      done
    fi
    "${start[@]}" build --keep_going "${args[@]}" "${modules[@]/#///}" //app:llm_core
    if [[ $1 == full ]]; then
      # The verified program itself, against the protocol and the shell.
      install -Dm755 bazel-bin/app/llm_core "$LAB/bin/llm-core-rattle"
      cd "$root"
      CORE_CMD="[\"$LAB/bin/llm-core-rattle\"]" node --test ../shell/tests/conformance.test.ts ../shell/tests/shell.test.ts
    fi
    ;;
  *) echo 'Expected host, conformance, build, analyze or full' >&2; exit 2 ;;
esac
