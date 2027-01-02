#!/usr/bin/env bash
# 재잠금 정리의 계약을 실측한다.
#   (a) 풀린 상태에서 vp가 다른 프로그램으로 exec해도 그 프로세스가 죽지 않는다
#   (b) 잠금 전이 뒤 유예가 지나면 대상 프로세스만 끝나고 기록이 남는다
#   (c) 대상이 아닌 이름의 프로세스에는 아무것도 걸리지 않는다
#   (d) 시작한 뒤 대상 목록에서 빠지면 걸려 있던 타이머가 풀린다
# 앱은 /proc을 보지 않는다. 훅이 걸린 프로세스가 스스로 끝난다.
set -euo pipefail
repo=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
out="$work/hook"
bash "$repo/linux/flatpak/build-host-hook.sh" "$out" "$(git -C "$repo" rev-parse HEAD)" >/dev/null

boot=$(cat /proc/sys/kernel/random/boot_id)
fail() { echo "$1" >&2; exit 1; }

# exec하는 쪽. 훅이 걸린 이름(vp)으로 시작해 다른 프로그램이 된다.
cat > "$work/vpexec.c" <<'EOF'
#include <unistd.h>
int main(void) { execl("/bin/sleep", "sleep", "10", (char *)0); return 127; }
EOF
cc -O0 -o "$work/vp" "$work/vpexec.c"

# 사건마다 새 정책 디렉터리를 쓴다. 앞 사건의 대기 파일이 남지 않게.
policy() {
    local dir="$work/$1"
    mkdir -p "$dir/current" "$dir/bin"
    : > "$dir/current/outerlock.exec-deny"
    chmod 700 "$dir"
    chmod 600 "$dir/current/outerlock.exec-deny"
    printf 'vp\npnpm\n' > "$dir/reap-targets"
    chmod 600 "$dir/reap-targets"
    printf '%s\n' "$dir"
}

# (a) 풀린 상태에서 exec. alarm(2) 시절에는 여기서 자식이 죽었다.
dir=$(policy a)
cp "$work/vp" "$dir/bin/vp"
OUTERLOCK_POLICY_DIR="$dir" LD_PRELOAD="$out/outerlockexec.so" "$dir/bin/vp" &
pid=$!
sleep 4
kill -0 "$pid" 2>/dev/null || fail "(a) 풀린 상태의 exec가 죽었다"
wait "$pid" || fail "(a) exec한 프로세스가 비정상 종료했다"
echo "(a) 풀린 상태에서 exec한 프로세스가 끝까지 살아 있었다"

# (b) 잠금 전이 + 유예 경과. 그 프로세스만 끝나고 reap-done에 남는다.
dir=$(policy b)
cp /bin/sleep "$dir/bin/vp"
OUTERLOCK_POLICY_DIR="$dir" LD_PRELOAD="$out/outerlockexec.so" "$dir/bin/vp" 120 &
pid=$!
sleep 2
kill -0 "$pid" 2>/dev/null || fail "(b) 시험 프로세스가 잠금 전에 죽었다"
printf 'vp\n' > "$dir/current/outerlock.exec-deny"
printf 'boot %s\ndue %s\ntool vp\n' "$boot" "$(( $(date +%s) + 1 ))" > "$dir/reap-pending"
chmod 600 "$dir/reap-pending"
ended=0
for _ in $(seq 1 70); do
    if ! kill -0 "$pid" 2>/dev/null; then ended=1; break; fi
    sleep 1
done
if [ "$ended" = 0 ]; then kill "$pid" 2>/dev/null || true; fail "(b) 유예가 지나도 끝나지 않았다"; fi
wait "$pid" 2>/dev/null || true
grep -q "^vp $pid " "$dir/reap-done" 2>/dev/null || fail "(b) 끝났지만 기록이 없다"
echo "(b) 잠금 뒤 유예가 지나 대상이 스스로 끝나고 기록됐다"

# (c) 대상이 아닌 이름. 잠금이 걸려도 아무 일이 없다.
dir=$(policy c)
cp /bin/sleep "$dir/bin/foo"
printf 'boot %s\ndue %s\ntool foo\n' "$boot" "$(( $(date +%s) - 1 ))" > "$dir/reap-pending"
chmod 600 "$dir/reap-pending"
OUTERLOCK_POLICY_DIR="$dir" LD_PRELOAD="$out/outerlockexec.so" "$dir/bin/foo" 40 &
pid=$!
sleep 8
kill -0 "$pid" 2>/dev/null || fail "(c) 대상이 아닌 프로세스가 죽었다"
kill "$pid" 2>/dev/null || true
wait "$pid" 2>/dev/null || true
echo "(c) 대상이 아닌 프로세스는 잠금과 무관하게 살아 있었다"

# (d) 시작한 뒤 대상 목록에서 빠지면 풀린다.
dir=$(policy d)
cp /bin/sleep "$dir/bin/vp"
OUTERLOCK_POLICY_DIR="$dir" LD_PRELOAD="$out/outerlockexec.so" "$dir/bin/vp" 60 &
pid=$!
sleep 2
printf 'boot %s\ndue %s\ntool vp\n' "$boot" "$(( $(date +%s) + 3 ))" > "$dir/reap-pending"
chmod 600 "$dir/reap-pending"
sleep 4
: > "$dir/reap-targets"
sleep 12
kill -0 "$pid" 2>/dev/null || fail "(d) 대상에서 빠졌는데 끝났다"
kill "$pid" 2>/dev/null || true
wait "$pid" 2>/dev/null || true
echo "(d) 대상 목록에서 빠진 프로세스는 살아 있었다"
