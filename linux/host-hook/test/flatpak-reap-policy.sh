#!/usr/bin/env bash
# A vp that was already running when the lock started ends itself once the
# pending deadline passes, and the hook records it. The app never scans /proc:
# only the hooked process acts, on itself.
set -euo pipefail
repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
out="$work/hook"
bash "$repo/linux/flatpak/build-host-hook.sh" "$out" "$(git -C "$repo" rev-parse HEAD)" >/dev/null

policy="$work/policy"
mkdir -p "$policy/current" "$policy/bin"
: > "$policy/current/outerlock.exec-deny"
chmod 700 "$policy"
chmod 600 "$policy/current/outerlock.exec-deny"
printf '#!/bin/sh\ni=0\nwhile [ $i -lt 300 ]; do sleep 1; i=$((i+1)); done\n' > "$policy/bin/vp"
chmod +x "$policy/bin/vp"

# Unlocked first: the process starts with an empty deny list, as it would before
# a lock. The hook must still be watching afterwards.
OUTERLOCK_POLICY_DIR="$policy" LD_PRELOAD="$out/outerlockexec.so" "$policy/bin/vp" &
pid=$!
sleep 2
kill -0 "$pid" 2>/dev/null || { echo "the test process died before the lock" >&2; exit 1; }

printf 'vp\n' > "$policy/current/outerlock.exec-deny"
due=$(( $(date +%s) + 1 ))
printf 'boot %s\ndue %s\ntool vp\n' "$(cat /proc/sys/kernel/random/boot_id)" "$due" > "$policy/reap-pending"
chmod 600 "$policy/reap-pending"

for _ in $(seq 1 45); do
    if ! kill -0 "$pid" 2>/dev/null; then
        if grep -q '^vp ' "$policy/reap-done"; then
            echo "reaper ended the locked vp and recorded it"
            exit 0
        fi
        echo "the process ended without a record" >&2
        exit 1
    fi
    sleep 1
done
kill "$pid" 2>/dev/null || true
echo "the reaper never ended the process" >&2
exit 1
