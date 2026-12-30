#!/usr/bin/env bash
set -euo pipefail
: "${ANDROID_NDK_HOME:?Android NDK required}"
case "${1:?target}" in
  aarch64-linux-android) target=aarch64-linux-android; clang=aarch64-linux-android26-clang ;;
  x86_64-linux-android) target=x86_64-linux-android; clang=x86_64-linux-android26-clang ;;
  *) exit 64 ;;
esac
kind="${2:?runtime or bootstrap}"; shift 2
key="${target//-/_}"
upper="${key^^}"
bin="$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/linux-x86_64/bin"
export "CARGO_TARGET_${upper}_LINKER=$bin/$clang" "CC_${key}=$bin/$clang" "CXX_${key}=$bin/$clang++" "AR_${key}=$bin/llvm-ar"
case "$kind" in
  runtime) cargo build --locked --release --lib --target "$target" "$@" ;;
  bootstrap) cargo build --locked --release --manifest-path hot-update/Cargo.toml --lib --target "$target" "$@" ;;
  *) exit 64 ;;
esac
