#!/usr/bin/env bash
# The push gate: nothing reaches main without the checks that CI runs.
# Usage: ci/pre-push.sh   (exit 0 only when both pass)
set -euo pipefail
cd "$(dirname "$0")/.."
export CARGO_INCREMENTAL="${CARGO_INCREMENTAL:-0}"
cargo test --locked --all-targets
cargo clippy --locked --all-targets -- -D warnings

# The host build compiles nothing behind cfg(target_os = "android"), so a break
# there passed this gate and failed CI. Check that target too.
#
# It needs the NDK (C dependencies), a JDK and an Android platform jar (the
# slint Android backend compiles a Java helper). Install them with
# /workspace/install-ndk.sh and /workspace/install-android-sdk.sh after a
# sandbox rebuild. A missing piece is a gate failure, never a skip, so this hole
# cannot come back silently.
NDK="${ANDROID_NDK_HOME:-/tmp/ndk}"
TC="$NDK/toolchains/llvm/prebuilt/linux-x86_64/bin"
CLANG="$TC/aarch64-linux-android26-clang"
JAVA_HOME="${JAVA_HOME:-/tmp/jdk}"
ANDROID_HOME="${ANDROID_HOME:-/tmp/android-sdk}"
for needed in "$CLANG" "$JAVA_HOME/bin/javac" "$ANDROID_HOME/platforms/android-34/android.jar"; do
    if [ ! -e "$needed" ]; then
        printf 'pre-push gate: missing %s (run /workspace/install-ndk.sh and /workspace/install-android-sdk.sh)\n' "$needed" >&2
        exit 1
    fi
done
PATH="$TC:$JAVA_HOME/bin:$PATH" \
JAVA_HOME="$JAVA_HOME" ANDROID_HOME="$ANDROID_HOME" ANDROID_SDK_ROOT="$ANDROID_HOME" \
CC_aarch64_linux_android="$CLANG" \
AR_aarch64_linux_android="$TC/llvm-ar" \
CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER="$CLANG" \
    cargo check --locked --target aarch64-linux-android
printf 'pre-push gate passed\n'
