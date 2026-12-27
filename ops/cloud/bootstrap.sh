#!/usr/bin/env bash
set -Eeuo pipefail

ROOT=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
LAB=${LAB:-"$HOME/rattle-tools"}
RATTLE_SRC=${RATTLE_SRC:-"$HOME/rattle-work/upstream"}
RATTLE_COMMIT=3237c1496bb7566637d2bacf51c67d8c984d4e56
RUST_TOOLCHAIN=nightly-2026-08-15
BAZELISK_VERSION=1.31.0
NODE_VERSION=24.13.0
LOG_DIR="$LAB/logs"
mkdir -p "$LAB/bin" "$LAB/downloads" "$LAB/cargo" "$LAB/rustup" "$LOG_DIR"
export CARGO_HOME="$LAB/cargo" RUSTUP_HOME="$LAB/rustup"
export CARGO_TARGET_DIR="$LAB/target"
export PATH="$LAB/bin:$CARGO_HOME/bin:$PATH"
export USE_BAZEL_VERSION=9.3.1

step() {
  local name=$1; shift
  local log="$LOG_DIR/$name.log" start=$SECONDS
  echo "==> $name"
  if [[ -x /usr/bin/time ]]; then
    /usr/bin/time -v -o "$log.time" "$@" >"$log" 2>&1 || { cat "$log"; return 1; }
  else
    "$@" >"$log" 2>&1 || { cat "$log"; return 1; }
  fi
  printf '%s elapsed=%ss log=%s\n' "$name" "$((SECONDS-start))" "$log"
}

if (( EUID == 0 )); then echo 'Run as a normal user with sudo available.' >&2; exit 2; fi
grep -qw avx2 /proc/cpuinfo || { echo 'AVX2 CPU required.' >&2; exit 2; }
mem_kib=$(awk '/MemTotal:/ {print $2}' /proc/meminfo)
(( mem_kib >= 32000000 )) || { echo "Need a 32 GiB class VM; found about $((mem_kib/1048576)) GiB." >&2; exit 2; }
(( $(nproc) >= 8 )) || echo 'Warning: fewer than 8 CPUs; bootstrap will take longer.' >&2

step packages sudo apt-get update
step packages-install sudo apt-get install -y build-essential ca-certificates curl git pkg-config python3 xz-utils zstd

if [[ ! -x "$LAB/bin/bazelisk" ]]; then
  asset="bazelisk-linux-amd64"
  base="https://github.com/bazelbuild/bazelisk/releases/download/v$BAZELISK_VERSION"
  curl -fL "$base/$asset" -o "$LAB/downloads/$asset"
  curl -fL "$base/$asset.sha256" -o "$LAB/downloads/$asset.sha256"
  (cd "$LAB/downloads" && sha256sum -c "$asset.sha256")
  install -m 0755 "$LAB/downloads/$asset" "$LAB/bin/bazelisk"
fi
# check.sh calls bazel; bazelisk picks the version from USE_BAZEL_VERSION.
ln -sfn bazelisk "$LAB/bin/bazel"

if [[ ! -x "$CARGO_HOME/bin/rustup" ]]; then
  curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs -o "$LAB/downloads/rustup-init.sh"
  sh "$LAB/downloads/rustup-init.sh" -y --no-modify-path --profile minimal --default-toolchain none
fi
step rust-toolchain rustup toolchain install "$RUST_TOOLCHAIN" --profile minimal
step rust-target rustup target add x86_64-unknown-linux-musl --toolchain "$RUST_TOOLCHAIN"

if [[ ! -x "$LAB/bin/node" ]]; then
  node_tar="node-v$NODE_VERSION-linux-x64.tar.xz"
  base="https://nodejs.org/dist/v$NODE_VERSION"
  curl -fL "$base/$node_tar" -o "$LAB/downloads/$node_tar"
  curl -fL "$base/SHASUMS256.txt" -o "$LAB/downloads/SHASUMS256.txt"
  (cd "$LAB/downloads" && grep " $node_tar\$" SHASUMS256.txt | sha256sum -c -)
  mkdir -p "$LAB/node"
  tar -xJf "$LAB/downloads/$node_tar" -C "$LAB/node" --strip-components=1
  ln -s "$LAB/node/bin/node" "$LAB/bin/node"
  ln -s "$LAB/node/bin/npm" "$LAB/bin/npm"
fi

if [[ ! -d "$RATTLE_SRC/.git" ]]; then
  mkdir -p "$(dirname -- "$RATTLE_SRC")"
  git clone https://github.com/anthropics/rattle.git "$RATTLE_SRC"
fi
step checkout git -C "$RATTLE_SRC" fetch --depth=1 origin "$RATTLE_COMMIT"
step checkout-pin git -C "$RATTLE_SRC" checkout --detach "$RATTLE_COMMIT"
test "$(git -C "$RATTLE_SRC" rev-parse HEAD)" = "$RATTLE_COMMIT"

if [[ ! -x "$RATTLE_SRC/rattle/build/rattle" ]]; then
  step rattle-bootstrap bash -lc "cd '$RATTLE_SRC/rattle' && ./bootstrap.sh"
fi
# CARGO_TARGET_DIR puts the binary here; check.sh adds this folder to PATH.
if [[ ! -x "$LAB/target/release/antt" ]]; then
  step antt-build cargo +"$RUST_TOOLCHAIN" build --locked --release -p antt --manifest-path "$RATTLE_SRC/antt/Cargo.toml" -j 2
fi

step bazel-analysis bash -lc "cd '$ROOT' && LAB='$LAB' RATTLE_SRC='$RATTLE_SRC' bash experiments/rattle/check.sh analyze"
step host-check bash -lc "cd '$ROOT' && LAB='$LAB' RATTLE_SRC='$RATTLE_SRC' bash experiments/rattle/check.sh check"

archive="$HOME/rattle-artifacts.tar.zst"
step package-artifacts bash -lc "tar --zstd -cf '$archive' -C '$HOME' 'rattle-tools' 'rattle-work/upstream'"
printf 'Artifacts: %s\nLogs: %s\n' "$archive" "$LOG_DIR"
