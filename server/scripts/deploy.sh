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

# cf deploy only picks up the worker's configuration from a file it finds here, so
# the production values are written for this run and removed on exit.
test ! -e cloudflare.config.ts
trap 'rm -f cloudflare.config.ts' EXIT
(cd .. && python3 tooling/worker-production-config.py > server/cloudflare.config.ts)

# `cf d1 migrations apply` has resent a statement whose first attempt had already
# committed: D1 answers "duplicate column name", the CLI stops, and the deploy
# ends half done even though the migration is applied and recorded. A retry is
# only safe when the database agrees every file in the directory is recorded, so
# that is what is checked before continuing.
apply_migrations() {
    local dir="$1"
    local output status
    set +e
    output=$(cf d1 migrations apply "$OUTERLOCK_D1_ID" --dir "$dir" 2>&1)
    status=$?
    set -e
    printf '%s\n' "$output"
    if [[ $status -eq 0 ]]; then return 0; fi
    if ! grep -qiE 'duplicate (column|table)|already exists' <<<"$output"; then
        return "$status"
    fi
    local recorded
    set +e
    recorded=$(cf d1 query "$OUTERLOCK_D1_ID" --sql 'SELECT name FROM d1_migrations' 2>&1)
    set -e
    local missing=0 file
    while read -r file; do
        [[ -z $file ]] && continue
        if ! grep -q -- "$file" <<<"$recorded"; then
            echo "migrations: $file is not recorded as applied" >&2
            missing=1
        fi
    done < <(cd "$dir" && ls ./*.sql 2>/dev/null | sed 's#^\./##')
    if [[ $missing -ne 0 ]]; then return "$status"; fi
    echo "migrations: the resent statement was already applied; continuing"
    return 0
}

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
    apply_migrations ./migrations
    cf d1 migrations apply "$OUTERLOCK_D1_ID" --dir ./migrations/cutover --pattern './migrations/cutover/2-*.sql'
else
    apply_migrations ./migrations
fi

cf deploy
