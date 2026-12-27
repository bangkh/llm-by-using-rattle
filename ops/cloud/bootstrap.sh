#!/usr/bin/env bash
set -Eeuo pipefail

ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
LAB=${LAB:-"$HOME/rattle-tools"}
RATTLE_SRC=${RATTLE_SRC:-"$HOME/rattle-work/upstream"}
RATTLE_COMMIT=3237c1496bb7566637d2bacf51c67d8c984d4e56
RUST_TOOLCHAIN=nightly-2026-08-15
BAZELISK_VERSION=1.31.0
NODE_VERSION=24.13.0
export LAB RATTLE_SRC
LOG_DIR="$LAB/logs"
mkdir -p "$LAB/bin" "$LAB/downloads" "$LAB/cargo" "$LAB/rustup" "$LOG_DIR"
export CARGO_HOME="$LAB/cargo" RUSTUP_HOME="$LAB/rustup"
export BAZELISK_HOME="$LAB/bazelisk"
export PATH="$LAB/bin:$CARGO_HOME/bin:$PATH"
export USE_BAZEL_VERSION=9.3.1

step() {
  local name=$1; shift
  local log="$LOG_DIR/$name.log" start=$SECONDS
  echo "==> $name"
  if [[ -x /usr/bin/time ]]; then
    /usr/bin/time -v -o "$log.time" "$@" >"$log" 2>&1 || { cat "$log" "$log.time"; return 1; }
    cat "$log.time"
  else
    "$@" >"$log" 2>&1 || { cat "$log"; return 1; }
  fi
  printf '%s elapsed=%ss log=%s\n' "$name" "$((SECONDS-start))" "$log"
}

if (( EUID == 0 )); then echo 'Run as a normal user with sudo available.' >&2; exit 2; fi
[[ $(uname -m) == x86_64 ]] || { echo 'x86-64 required.' >&2; exit 2; }
grep -qx 'VERSION_ID="24.04"' /etc/os-release || { echo 'Ubuntu 24.04 required.' >&2; exit 2; }
tools_dir=$(realpath --relative-to="$HOME" "$LAB")
source_dir=$(realpath -m --relative-to="$HOME" "$RATTLE_SRC")
for dir in "$tools_dir" "$source_dir"; do
  [[ $dir != . && $dir != .. && $dir != ../* ]] || { echo 'Use dedicated directories under HOME for the archive.' >&2; exit 2; }
done
grep -qw avx2 /proc/cpuinfo || { echo 'AVX2 CPU required.' >&2; exit 2; }
mem_kib=$(awk '/MemTotal:/ {print $2}' /proc/meminfo)
(( mem_kib >= 32000000 )) || { echo "Need a 32 GiB class VM; found about $((mem_kib/1048576)) GiB." >&2; exit 2; }
(( $(nproc) >= 8 )) || echo 'Warning: fewer than 8 CPUs; bootstrap will take longer.' >&2

packages=(build-essential ca-certificates curl git pkg-config python3 time xz-utils zstd)
if ! dpkg-query -W -f='${db:Status-Status}\n' "${packages[@]}" 2>/dev/null | awk '$0 != "installed" {bad=1} END {exit bad}'; then
  step packages sudo apt-get update
  step packages-install sudo apt-get install -y "${packages[@]}"
fi

if [[ ! -x "$LAB/bin/bazelisk" ]]; then
  asset="bazelisk-linux-amd64"
  base="https://github.com/bazelbuild/bazelisk/releases/download/v$BAZELISK_VERSION"
  curl -fL "$base/$asset" -o "$LAB/downloads/$asset"
  echo "37c6c243a5a0d2cb6a16a74012c108c47ae9eb5c0455251881e66e7f393a4ce1  $LAB/downloads/$asset" | sha256sum -c -
  install -m 0755 "$LAB/downloads/$asset" "$LAB/bin/bazelisk"
fi
# check.sh calls bazel; bazelisk picks the version from USE_BAZEL_VERSION.
ln -sfn bazelisk "$LAB/bin/bazel"

if [[ ! -x "$CARGO_HOME/bin/rustup" ]]; then
  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs -o "$LAB/downloads/rustup-init.sh"
  sh "$LAB/downloads/rustup-init.sh" -y --no-modify-path --profile minimal --default-toolchain none
fi
if ! rustup target list --installed --toolchain "$RUST_TOOLCHAIN" 2>/dev/null | grep -qx x86_64-unknown-linux-musl; then
  step rust-toolchain rustup toolchain install "$RUST_TOOLCHAIN" --profile minimal --target x86_64-unknown-linux-musl
fi

if [[ ! -x "$LAB/bin/node" ]]; then
  node_tar="node-v$NODE_VERSION-linux-x64.tar.xz"
  base="https://nodejs.org/dist/v$NODE_VERSION"
  curl -fL "$base/$node_tar" -o "$LAB/downloads/$node_tar"
  curl -fL "$base/SHASUMS256.txt" -o "$LAB/downloads/SHASUMS256.txt"
  (cd "$LAB/downloads" && grep " $node_tar\$" SHASUMS256.txt | sha256sum -c -)
  mkdir -p "$LAB/node"
  tar -xJf "$LAB/downloads/$node_tar" -C "$LAB/node" --strip-components=1
  ln -sfn ../node/bin/node "$LAB/bin/node"
fi

if [[ ! -d "$RATTLE_SRC/.git" ]]; then
  mkdir -p "$(dirname -- "$RATTLE_SRC")"
  git clone https://github.com/anthropics/rattle.git "$RATTLE_SRC"
fi
if ! git -C "$RATTLE_SRC" cat-file -e "$RATTLE_COMMIT^{commit}" 2>/dev/null; then
  step checkout git -C "$RATTLE_SRC" fetch --depth=1 origin "$RATTLE_COMMIT"
fi
if [[ $(git -C "$RATTLE_SRC" rev-parse HEAD) != "$RATTLE_COMMIT" ]]; then
  step checkout-pin git -C "$RATTLE_SRC" checkout --detach "$RATTLE_COMMIT"
fi
test "$(git -C "$RATTLE_SRC" rev-parse HEAD)" = "$RATTLE_COMMIT"
test -d "$RATTLE_SRC/x86-model/x86"

build="$RATTLE_SRC/rattle/build"
antt="$LAB/target/release/antt"
if [[ ! -x "$build/rattle" || ! -f "$build/.$RATTLE_COMMIT" || ( ! -x $antt && ! -x "$build/cargo/release/antt" ) ]]; then
  step rattle-bootstrap env -C "$RATTLE_SRC/rattle" ./bootstrap.sh
  test -x "$build/rattle"
  test -x "$build/cargo/release/antt"
  touch "$build/.$RATTLE_COMMIT"
fi
# Upstream stage 0 already built and installed AnTT, including its pinned allocator.
if [[ ! -x $antt || "$build/cargo/release/antt" -nt $antt ]]; then
  install -Dm755 "$build/cargo/release/antt" "$antt"
fi

step bazel-analysis bash "$ROOT/experiments/rattle/check.sh" analyze
step core-analysis bash "$ROOT/core/check.sh" analyze

archive="$HOME/rattle-artifacts.tar.zst"
if [[ ! -s $archive || "$build/rattle" -nt $archive || "$antt" -nt $archive ]]; then
  step package-artifacts tar --zstd -cf "$archive.partial" -C "$HOME" \
    --exclude="$source_dir/rattle/build/stage[1-5]" --exclude="$source_dir/rattle/build/cargo" \
    -- "$tools_dir"/{bin,node,cargo/bin,rustup,bazelisk,bazel-repos,target/release/antt} "$source_dir"
  mv -f -- "$archive.partial" "$archive"
fi
printf 'Artifacts: %s\nLogs: %s\n' "$archive" "$LOG_DIR"
step host-check bash "$ROOT/experiments/rattle/check.sh" check
