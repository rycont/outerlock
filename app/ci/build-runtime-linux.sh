#!/usr/bin/env bash
# Linux half of a release: the two desktop binaries. No secrets. Tests and lint
# are the check-linux job's work, so they are not called from here.
set -euo pipefail
: "${OUTERLOCK_RUNTIME_PUBLIC_KEY:?runtime public key}" "${OUTPUT:?artifact directory}"
export CARGO_INCREMENTAL="${CARGO_INCREMENTAL:-1}"
mkdir -p "$OUTPUT"
cargo build --locked --release --bin outerlock
cargo build --locked --release --manifest-path hot-update/Cargo.toml \
  --features network,linux-launcher,manifest-signer \
  --bin outerlock-launcher --bin outerlock-sign-p256
install -Dm755 target/release/outerlock "$OUTPUT/linux-runtime"
install -Dm755 hot-update/target/release/outerlock-launcher "$OUTPUT/outerlock-launcher"
install -Dm755 hot-update/target/release/outerlock-sign-p256 "$OUTPUT/outerlock-sign-p256"
