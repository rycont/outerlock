#!/usr/bin/env bash
# Run only subprocess fixtures; never change any user or system preload setting.
set -euo pipefail
repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd)
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
root="$work/home/.var/app/dev.rycont.Outerlock/data/outerlock-policy"
mkdir -p "$root/gen1" "$root/gen2" "$root/gen3" "$work/home/.cache/outerlock-tools/current"
ln -s gen1 "$root/current"
if [[ $# -eq 1 ]]; then
  cp -- "$1" "$work/outerlockexec.so"
elif [[ $# -eq 0 ]]; then
  cc -O2 -Wall -Wextra -Werror -fPIC -shared -o "$work/outerlockexec.so" "$repo/linux/host-hook/outerlockexec.c"
else
  printf '%s\n' 'usage: flatpak-exec-policy.sh [built-hook.so]' >&2
  exit 2
fi
printf '#include <stdio.h>\nint main(void) { puts("RAN-FIXTURE"); return 0; }\n' | cc -o "$work/vp" -x c -
cp "$work/vp" "$work/vp-suffix"
cp "$work/vp" "$work/fifteencharname-and-unrelated-suffix"
printf '#!/bin/sh\nprintf "%%s\\n" RAN-FIXTURE\n' > "$work/pnpm.js"
chmod +x "$work/pnpm.js"
printf 'pnpm\nvp\nfifteencharname\n' > "$root/gen1/outerlock.exec-deny"
printf 'pnpm\n' > "$root/gen2/outerlock.exec-deny"
: > "$root/gen3/outerlock.exec-deny"
# Contradicting old status files prove the new code does not consult them.
printf '1 unlocked\n' > "$root/gen1/outerlock.status"
printf '1 locked\n' > "$root/gen3/outerlock.status"
printf '1 locked\n' > "$work/home/.cache/outerlock.status"
printf '1 locked\n' > "$work/home/.cache/outerlock-tools/current/vp"
run() {
  local want=$1 result=0; shift
  env -u OUTERLOCK_POLICY_DIR HOME="$work/home" LD_PRELOAD="$work/outerlockexec.so" "$@" > "$work/out" 2> "$work/err" || result=$?
  if [ "$want" = pass ]; then
    test "$result" -eq 0 && grep -qx RAN-FIXTURE "$work/out" && test ! -s "$work/err"
  else
    test "$result" -eq 1 && test ! -s "$work/out" && grep -Fq "Outerlock: 잠금 중에는 $want" "$work/err"
  fi || { printf 'unexpected launch result (wanted %s, received %s)\n' "$want" "$result"; cat "$work/out" "$work/err"; return 1; }
}
select_gen() { ln -s "$1" "$root/.next"; mv -Tf "$root/.next" "$root/current"; }
run vp "$work/vp"
run pnpm "$work/pnpm.js"
run pnpm /bin/sh "$work/pnpm.js"
run pass "$work/vp-suffix"
run pass "$work/fifteencharname-and-unrelated-suffix"
select_gen gen2
run pass "$work/vp"
run pnpm "$work/pnpm.js"
select_gen gen3
run pass "$work/vp"
run pass "$work/pnpm.js"
printf 'vp\ninvalid/name\n' > "$root/gen3/outerlock.exec-deny"
run pass "$work/vp"
rm "$root/gen3/outerlock.exec-deny"
run pass "$work/vp"
printf 'Passed: launch names, partial/full release, no legacy policy reads, missing/malformed file handling.\n'
