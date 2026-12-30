#!/usr/bin/env bash
# The deploy: the migrations the code defines, then the worker. Run it as
# `npm run deploy`, so `cf` resolves to the pinned one.
#
# It authenticates with CLOUDFLARE_API_TOKEN, which needs Workers Scripts:Edit
# and D1:Edit. The token a Workers Builds trigger generates for itself carries
# Workers Scripts, KV and R2 but no D1, so a build-triggered deploy needs its own
# token in the trigger environment (`cf accounts tokens`).
set -euo pipefail
cd "$(dirname "$0")/.."

: "${OUTERLOCK_D1_ID:?OUTERLOCK_D1_ID is required}"

test ! -e cloudflare.config.ts
trap 'rm -f cloudflare.config.ts' EXIT
(cd .. && python3 tooling/worker-production-config.py > server/cloudflare.config.ts)

# The cutover renames the old tables out of the way, so it has to happen around
# the generated schema, once, and only while the old shape is still in place.
# It normally runs from the NAS first (docs/CUTOVER.md step 3); this guard finds
# it done and skips. Delete the cutover branch once the cutover has succeeded.
verdict=$(cf d1 query "$OUTERLOCK_D1_ID" --sql "
    SELECT CASE
        WHEN EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'entities')
         AND NOT EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'legacy_entities')
        THEN 'cutover-pending' ELSE 'cutover-done' END AS verdict" 2>&1 || true)

if [[ $verdict == *cutover-pending* ]]; then
    cf d1 migrations apply "$OUTERLOCK_D1_ID" --dir ./migrations/cutover --pattern './migrations/cutover/1-*.sql'
    cf d1 migrations apply "$OUTERLOCK_D1_ID" --dir ./migrations
    cf d1 migrations apply "$OUTERLOCK_D1_ID" --dir ./migrations/cutover --pattern './migrations/cutover/2-*.sql'
else
    cf d1 migrations apply "$OUTERLOCK_D1_ID" --dir ./migrations
fi

cf deploy
