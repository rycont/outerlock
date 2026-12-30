#!/usr/bin/env bash
# The checks half of a release, in its own job so it runs while the release
# binaries build. Same commands and same profile as before the split.
set -euo pipefail
export CARGO_INCREMENTAL="${CARGO_INCREMENTAL:-1}"
cargo test --locked --release --all-targets
cargo clippy --locked --release --lib --bins -- -D warnings
