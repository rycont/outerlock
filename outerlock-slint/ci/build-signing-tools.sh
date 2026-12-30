#!/usr/bin/env bash
# The signer and the launcher are the same binaries a Linux build produces; a
# run that reuses the published Linux runtime still needs them.
set -euo pipefail
: "${OUTPUT:?artifact directory}"
export CARGO_INCREMENTAL="${CARGO_INCREMENTAL:-1}"
mkdir -p "$OUTPUT"
cargo build --locked --release --manifest-path hot-update/Cargo.toml \
  --features network,linux-launcher,manifest-signer \
  --bin outerlock-launcher --bin outerlock-sign-p256
install -Dm755 hot-update/target/release/outerlock-launcher "$OUTPUT/outerlock-launcher"
install -Dm755 hot-update/target/release/outerlock-sign-p256 "$OUTPUT/outerlock-sign-p256"
