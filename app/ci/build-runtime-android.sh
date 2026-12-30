#!/usr/bin/env bash
# Android half of a release: the runtime library and the bootstrap library that
# the shell APK carries. No secrets and no Gradle; the APK is built and signed
# in the fan-in job that holds the keystore.
set -euo pipefail
: "${OUTERLOCK_RUNTIME_PUBLIC_KEY:?runtime public key}" "${OUTPUT:?artifact directory}"
export CARGO_INCREMENTAL="${CARGO_INCREMENTAL:-1}"
mkdir -p "$OUTPUT"
ci/android-native.sh aarch64-linux-android runtime
ci/android-native.sh aarch64-linux-android bootstrap --features android-shell,network
# hot-update/ is its own package, so cargo puts its library in that
# package's target directory, not this one.
release="target/aarch64-linux-android/release"
bootstrap="hot-update/target/aarch64-linux-android/release"
install -Dm644 "$release/libouterlock.so" "$OUTPUT/android-runtime.so"
install -Dm644 "$bootstrap/libouterlock_hot_update.so" "$OUTPUT/android-bootstrap.so"
