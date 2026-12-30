#!/usr/bin/env bash
# Linux half of a release: tests, lint and the two desktop binaries. No secrets.
set -euo pipefail
: "${OUTERLOCK_RUNTIME_PUBLIC_KEY:?runtime public key}" "${OUTPUT:?artifact directory}"
export CARGO_INCREMENTAL="${CARGO_INCREMENTAL:-1}"
mkdir -p "$OUTPUT"
# Tests and lint run in their own job (ci/check-linux.sh) so a release build
# and its checks can run at the same time instead of one after the other.
if [ "${OUTERLOCK_SKIP_CHECKS:-0}" != "1" ]; then
  cargo test --locked --release --all-targets
fi
cargo build --locked --release --bin outerlock
cargo build --locked --release --manifest-path hot-update/Cargo.toml \
  --features network,linux-launcher,manifest-signer \
  --bin outerlock-launcher --bin outerlock-sign-p256
if [ "${OUTERLOCK_SKIP_CHECKS:-0}" != "1" ]; then
  # Lint last, on the artifacts the steps above already built: the same lints,
  # but clippy reuses the compiled dependencies instead of checking them cold.
  cargo clippy --locked --release --lib --bins -- -D warnings
fi
install -Dm755 target/release/outerlock "$OUTPUT/linux-runtime"
install -Dm755 hot-update/target/release/outerlock-launcher "$OUTPUT/outerlock-launcher"
install -Dm755 hot-update/target/release/outerlock-sign-p256 "$OUTPUT/outerlock-sign-p256"
