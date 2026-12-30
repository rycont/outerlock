#!/usr/bin/env bash
# The push gate: nothing reaches main without the checks that CI runs.
# Usage: ci/pre-push.sh   (exit 0 only when both pass)
set -euo pipefail
cd "$(dirname "$0")/.."
export CARGO_INCREMENTAL="${CARGO_INCREMENTAL:-0}"
cargo test --locked --all-targets
cargo clippy --locked --all-targets -- -D warnings
printf 'pre-push gate passed\n'
