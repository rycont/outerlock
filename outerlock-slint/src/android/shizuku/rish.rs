//! 안드로이드 잠금 집행. Java를 거치지 않고 rish로 바로 명령한다.
//!
//! 판정은 두 가지뿐이다. 서버가 준 목록(지금 잠겨야 하는 집합)은 전부 서스펜드하고,
//! 목록에 없는데 서스펜드된 앱은 되돌린다. 전체 해제면 목록이 비어 모두 풀린다.
//! 개별 명령이 실패하면 아무것도 하지 않은 것으로 보고, 잠금이 멱등이라 소유 집합을
//! 따로 기록하지 않는다.

use crate::lock_plan::{PLAY_STORE, parse_dump, plan, safe, store_state};
use std::collections::BTreeSet;
use std::io::Read;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

/// rish 한 번의 상한. `pm` 명령은 몇 초면 끝나므로 짧게 둔다.
const COMMAND_TIMEOUT: Duration = Duration::from_secs(20);
/// `dumpsys package`는 앱이 많은 기기에서 1분 가까이 걸린다(측정: 이 폰에서 40초대).
/// 덤프만 따로 넉넉히 기다린다. 짧게 끊으면 덤프가 잘려 프로필 줄을 못 찾는다.
const DUMP_TIMEOUT: Duration = Duration::from_secs(120);
/// 전체 `dumpsys package`는 기기에 따라 10MB를 넘는다(측정: Galaxy S23에서 11.6MB).
/// 상한에 걸리면 읽기를 멈춰 자식이 파이프에 막히므로, 필요한 두 줄만 폰에서 걸러
/// 받는다(측정: 196KB, 1.7-1.9초, 같은 16개 판정). 상한은 안전망으로만 남긴다.
const MAX_OUTPUT: u64 = 64 << 20;
/// 패키지 헤더와 유저 상태 줄만 남긴다. 판정에 필요한 전부다.
const DUMP_COMMAND: &str = "dumpsys package | grep -E 'Package \\[|User [0-9]+:'";

/// 이 앱이 실행 중인 안드로이드 유저. 기기에는 보안 폴더 같은 프로필이 함께
/// 있고 그 프로필에도 앱이 깔려 있어, 덤프에서 유저를 고르면 남의 프로필을 잠근다.
fn own_user() -> Option<u32> {
    let status = std::fs::read_to_string("/proc/self/status").ok()?;
    let uid: u32 = status
        .lines()
        .find(|line| line.starts_with("Uid:"))?
        .split_whitespace()
        .nth(1)?
        .parse()
        .ok()?;
    Some(uid / 100_000)
}

/// 이 앱이 실행 중인 패키지 이름. 자기 자신을 정지시키지 않으려고 쓴다.
fn own_package() -> Option<String> {
    let raw = std::fs::read("/proc/self/cmdline").ok()?;
    let first = raw.split(|b| *b == 0).next()?;
    let name = String::from_utf8(first.to_vec()).ok()?;
    Some(name.split(':').next()?.to_string())
}

/// rish가 실패한 방식. 화면에 이유를 나눠 보여 주려고 구분한다.
enum RishError {
    Spawn,
    Timeout,
    Status,
}

fn rish(dex: &str, line: &str) -> Result<String, RishError> {
    rish_within(dex, line, COMMAND_TIMEOUT)
}

fn rish_within(dex: &str, line: &str, timeout: Duration) -> Result<String, RishError> {
    let mut child = Command::new("/system/bin/app_process")
        .arg(format!("-Djava.class.path={dex}"))
        .args([
            "/system/bin",
            "--nice-name=outerlock-rish",
            "rikka.shizuku.shell.ShizukuShellLoader",
            "-c",
            line,
        ])
        .env("RISH_APPLICATION_ID", own_package().unwrap_or_default())
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| RishError::Spawn)?;
    // 출력이 파이프를 채우면 자식이 멈추므로 읽기는 따로 돌린다.
    let stdout = child.stdout.take().ok_or(RishError::Spawn)?;
    let reader = std::thread::spawn(move || {
        let mut buffer = Vec::new();
        let _ = stdout.take(MAX_OUTPUT).read_to_end(&mut buffer);
        buffer
    });
    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(20))
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = reader.join();
                return Err(RishError::Timeout);
            }
        }
    };
    let bytes = reader.join().unwrap_or_default();
    if !status.success() {
        return Err(RishError::Status);
    }
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

/// `dumpsys package`의 `enabled=` 값. 2는 사용 안 함, 3은 사용자가 껐다(disable-user).
const STORE_DISABLED: i32 = 2;
const STORE_DISABLED_USER: i32 = 3;

/// 한 번의 rish로 끝낼 명령들. 패키지 이름은 plan이 이미 걸러 둔 값이다.
fn commands(user: u32, suspend: &[String], unsuspend: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    if !suspend.is_empty() {
        out.push(format!("cmd package suspend --user {user} {}", suspend.join(" ")));
    }
    if !unsuspend.is_empty() {
        out.push(format!("cmd package unsuspend --user {user} {}", unsuspend.join(" ")));
    }
    out
}

/// 스토어는 disable-user로 끄고, 풀 때는 서스펜드와 비활성 둘 다 되돌린다 — 서스펜드된
/// 스토어는 `pm enable`로 풀리지 않는다. 덤프에서 상태를 못 읽으면 건드리지 않는다.
fn store_command(
    user: u32,
    desired: &BTreeSet<String>,
    state: Option<(i32, bool)>,
) -> Vec<String> {
    let Some((enabled, suspended)) = state else {
        return Vec::new();
    };
    let mut out = Vec::new();
    if desired.contains(PLAY_STORE) {
        if !suspended && enabled != STORE_DISABLED_USER {
            out.push(format!("pm disable-user --user {user} {PLAY_STORE}"));
        }
    } else {
        if suspended {
            out.push(format!("cmd package unsuspend --user {user} {PLAY_STORE}"));
        }
        if matches!(enabled, STORE_DISABLED | STORE_DISABLED_USER) {
            out.push(format!("pm enable --user {user} {PLAY_STORE}"));
        }
    }
    out
}

/// 적용이 어느 단계에서 멈췄는지 그대로 화면에 띄울 수 있는 문장으로 돌려준다.
/// 실패를 삼키면 사용자는 물론 로그를 보는 쪽도 원인을 알 수 없다.
pub const DEX_UNAVAILABLE: &str = "Shizuku 연결을 확인해 주세요";
pub const RISH_TIMEOUT: &str = "Shizuku가 응답하지 않았어요";
pub const RISH_FAILED: &str = "Shizuku 실행이 실패했어요";
pub const EMPTY_DUMP: &str = "Shizuku 덤프가 비었어요";
pub const NO_PACKAGES: &str = "Shizuku 덤프에 앱 목록이 없어요";
pub const NO_PROFILE: &str = "이 프로필의 상태 줄이 없어요";
pub const APPLY_FAILED: &str = "적용 명령이 실패했어요";
/// 앱 적용은 끝났지만 스토어만 바꾸지 못했을 때. 앱 적용 실패와 구분해 보여 준다.
pub const STORE_FAILED: &str = "스토어를 바꾸지 못했어요";
/// 명령은 돌았지만 기기를 다시 읽어 확인하지 못했다. 성공으로 보고하지 않는다.
pub const UNCONFIRMED: &str = "적용을 확인하지 못했어요";

/// 마지막으로 기기에 적용한 목록. 덤프를 못 읽는 날에도 이걸로 되돌린다.
fn last_applied_path() -> Option<String> {
    let package = own_package()?;
    Some(format!(
        "/data/user/0/{package}/files/outerlock-last-applied"
    ))
}

fn read_last_applied() -> BTreeSet<String> {
    last_applied_path()
        .and_then(|path| std::fs::read_to_string(path).ok())
        .map(|text| {
            text.lines()
                .map(str::trim)
                .filter(|name| safe(name))
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

fn write_last_applied(packages: &BTreeSet<String>) {
    if let Some(path) = last_applied_path() {
        let body: String = packages.iter().map(|name| format!("{name}\n")).collect();
        let _ = std::fs::write(path, body);
    }
}

/// 덤프 없이, 마지막으로 적용한 목록만 믿고 기기를 맞춘다.
fn apply_without_dump(
    dex: &str,
    desired: &BTreeSet<String>,
    user: u32,
    reason: &'static str,
) -> Result<Option<&'static str>, String> {
    let last = read_last_applied();
    if last.is_empty() {
        return Err(reason.to_string());
    }
    let own = own_package();
    let (suspend, unsuspend) = plan(desired, &last, own.as_deref());
    // A single protected package used to fail the whole command, so the rest of
    // the list silently stayed unlocked. Suspend one by one when the batch fails
    // and keep what the device accepted.
    if !suspend.is_empty() {
        let batch = format!("cmd package suspend --user {user} {}", suspend.join(" "));
        if rish(dex, &batch).is_err() {
            let mut refused = Vec::new();
            for name in &suspend {
                if rish(dex, &format!("cmd package suspend --user {user} {name}")).is_err() {
                    refused.push(name.clone());
                }
            }
            if !refused.is_empty() {
                crate::android::alog!("apply: suspend refused for {}", refused.join(","));
            }
        }
    }
    if !unsuspend.is_empty() {
        let batch = format!("cmd package unsuspend --user {user} {}", unsuspend.join(" "));
        if rish(dex, &batch).is_err() {
            for name in &unsuspend {
                let _ = rish(dex, &format!("cmd package unsuspend --user {user} {name}"));
            }
        }
    }
    write_last_applied(&desired);
    // 덤프를 못 읽었으니 스토어의 지금 상태를 모른다. 건드리지 않는다.
    Ok(Some(UNCONFIRMED))
}

/// 설치된 패키지 이름. 기기 상태를 못 읽었을 때 되돌릴 대상을 찾는 데만 쓴다.
fn installed_packages(dex: &str, user: u32) -> Option<Vec<String>> {
    let out = rish_within(dex, &format!("pm list packages --user {user}"), DUMP_TIMEOUT).ok()?;
    let names: Vec<String> = out
        .replace('\r', "\n")
        .lines()
        .filter_map(|line| line.trim().strip_prefix("package:"))
        .map(str::trim)
        .filter(|name| safe(name))
        .map(str::to_string)
        .collect();
    (!names.is_empty()).then_some(names)
}

/// 한 번의 `cmd package unsuspend`는 제한된 패키지(예: knox attestation)에서 통째로
/// 멈춘다. 그래서 나눠 보내고, 거부된 덩어리만 하나씩 다시 시도한다.
const UNSUSPEND_CHUNK: usize = 20;

fn unsuspend_tolerating(dex: &str, user: u32, packages: &[String]) -> bool {
    let mut all_ok = true;
    for chunk in packages.chunks(UNSUSPEND_CHUNK) {
        let command = format!("cmd package unsuspend --user {user} {}", chunk.join(" "));
        if rish(dex, &command).is_ok() {
            continue;
        }
        for name in chunk {
            if rish(dex, &format!("cmd package unsuspend --user {user} {name}")).is_err() {
                all_ok = false;
            }
        }
    }
    all_ok
}

/// 기기 상태를 못 읽었을 때의 마지막 수단. 잠글 때는 목록을 그대로 내리고,
/// 풀 때는 설치된 앱을 전부 되돌린다 — 못 읽었다고 잠긴 채 두지 않는다.
/// 이 경로는 스토어를 건드리지 않는다(지금 상태를 모르므로).
fn apply_blind(
    dex: &str,
    desired: &BTreeSet<String>,
    user: u32,
) -> Result<Option<&'static str>, String> {
    let own = own_package();
    if desired.is_empty() {
        let installed = installed_packages(dex, user).ok_or_else(|| NO_PACKAGES.to_string())?;
        let targets: Vec<String> = installed
            .into_iter()
            .filter(|name| Some(name.as_str()) != own.as_deref())
            .collect();
        unsuspend_tolerating(dex, user, &targets);
    } else {
        // 여기서도 이 기기에 없는 앱은 빼고 보낸다. 없으면 명령 전체가 실패한다.
        let installed = installed_packages(dex, user).unwrap_or_default();
        let desired: BTreeSet<String> = desired
            .iter()
            .filter(|name| installed.iter().any(|have| have == *name))
            .cloned()
            .collect();
        let (suspend, _) = plan(&desired, &BTreeSet::new(), own.as_deref());
        if !suspend.is_empty() {
            rish(
                dex,
                &format!("cmd package suspend --user {user} {}", suspend.join(" ")),
            )
            .map_err(|_| APPLY_FAILED.to_string())?;
        }
        write_last_applied(&desired);
    }
    Ok(Some(UNCONFIRMED))
}

/// 서버가 준 목록으로 기기 상태를 맞춘다. dex는 Java가 준비한 읽기전용 rish DEX 경로다.
pub fn apply(dex: &str, desired: &BTreeSet<String>) -> Result<Option<&'static str>, String> {
    if dex.is_empty() {
        return Err(DEX_UNAVAILABLE.to_string());
    }
    let mut user = own_user().ok_or_else(|| APPLY_FAILED.to_string())?;
    // 덤프는 "지금 무엇이 잠겨 있는지"를 알려 준다. 못 읽으면 마지막 적용
    // 목록으로 되돌린다. 해제가 덤프 하나에 걸려 멈추면 안 된다.
    let dump = match rish_within(dex, DUMP_COMMAND, DUMP_TIMEOUT) {
        // 셸이 줄바꿈을 \r로만 돌려주는 경우가 있다. 그대로 두면 덤프 전체가
        // 한 줄이 되어 유저 줄을 하나도 못 찾는다.
        Ok(dump) => dump.replace('\r', "\n"),
        Err(RishError::Timeout) => return apply_without_dump(dex, desired, user, RISH_TIMEOUT),
        Err(_) => return apply_without_dump(dex, desired, user, RISH_FAILED),
    };
    if dump.trim().is_empty() {
        return apply_without_dump(dex, desired, user, EMPTY_DUMP);
    }
    if !dump.contains("Package [") {
        return apply_without_dump(dex, desired, user, NO_PACKAGES);
    }
    // 이 유저의 상태 줄이 없으면 유저 판별이 틀린 것이다. 덤프에 유저가 하나뿐이면
    // 그 유저로 본다. 둘 이상인데 내 유저가 없으면 어느 쪽인지 알 수 없으므로
    // 발견한 id를 그대로 보여 준다.
    let ids = crate::lock_plan::dump_user_ids(&dump);
    if !ids.contains(&user) {
        match ids.len() {
            1 => user = *ids.iter().next().expect("one user"),
            // 이 기기의 덤프에 유저 줄이 없으면 어느 프로필인지 알 수 없다. 여기서
            // 멈추면 잠금도 해제도 영영 안 되므로, 상태를 모르는 채로 맞춘다.
            _ => return apply_blind(dex, desired, user),
        }
    }
    // The server's list can name apps this device does not have. Asking the package
    // manager to suspend something absent fails the whole command, so drop them here
    // and say how many were dropped.
    let installed = crate::lock_plan::installed_in_dump(&dump, user);
    let wanted = desired.len();
    let mut kept: BTreeSet<String> = desired
        .iter()
        .filter(|name| installed.contains(*name))
        .cloned()
        .collect();
    if kept.len() != wanted {
        crate::android::alog!(
            "apply: {} of {wanted} wanted apps are installed here",
            kept.len()
        );
    }
    crate::android::alog!(
        "apply: dump lines={} packages={} installed={} user={user}",
        dump.lines().count(),
        dump.matches("Package [").count(),
        installed.len()
    );
    if kept.is_empty() && wanted != 0 {
        // The dump read went wrong, not the device: apply the server's list as it
        // stands rather than quietly doing nothing.
        crate::android::alog!("apply: the installed filter matched nothing; using the wanted list as it is");
        kept = desired.clone();
    }
    let desired = kept;
    let current = parse_dump(&dump, user);
    let own = own_package();
    let (suspend, unsuspend) = plan(&desired, &current, own.as_deref());
    let store = store_command(user, &desired, store_state(&dump, user, PLAY_STORE));
    // `pm` takes a package list, and every rish call starts a JVM (~2s), so one
    // call per side keeps a whole apply inside a few seconds.
    // A single protected package used to fail the whole command, so the rest of
    // the list silently stayed unlocked. Suspend one by one when the batch fails
    // and keep what the device accepted.
    if !suspend.is_empty() {
        let batch = format!("cmd package suspend --user {user} {}", suspend.join(" "));
        if rish(dex, &batch).is_err() {
            let mut refused = Vec::new();
            for name in &suspend {
                if rish(dex, &format!("cmd package suspend --user {user} {name}")).is_err() {
                    refused.push(name.clone());
                }
            }
            if !refused.is_empty() {
                crate::android::alog!("apply: suspend refused for {}", refused.join(","));
            }
        }
    }
    if !unsuspend.is_empty() {
        let batch = format!("cmd package unsuspend --user {user} {}", unsuspend.join(" "));
        if rish(dex, &batch).is_err() {
            for name in &unsuspend {
                let _ = rish(dex, &format!("cmd package unsuspend --user {user} {name}"));
            }
        }
    }
    write_last_applied(&desired);
    // 스토어는 따로 부른다. 여기서 실패해도 앱 적용은 이미 끝났으므로 그 사실만 돌려준다.
    let mut store_failed = false;
    for command in store {
        if rish(dex, &command).is_err() {
            store_failed = true;
        }
    }
    // 명령이 0으로 끝났다는 것만으로는 적용됐다고 할 수 없다. 기기를 다시 읽어
    // 확인하고, 어긋나면 어느 패키지인지 남긴다.
    match unapplied(dex, user, &suspend, &unsuspend) {
        Ok(refused) if !refused.is_empty() => {
            crate::android::alog!("apply: device still disagrees for {}", refused.join(","));
            return Err(APPLY_FAILED.to_string());
        }
        Ok(_) => (),
        Err(()) => return Ok(Some(UNCONFIRMED)),
    }
    if store_failed {
        Ok(Some(STORE_FAILED))
    } else {
        Ok(None)
    }
}

/// 다시 읽은 덤프에서 아직 맞지 않는 패키지. 확인 자체를 못 하면 Err.
fn unapplied(
    dex: &str,
    user: u32,
    suspend: &[String],
    unsuspend: &[String],
) -> Result<Vec<String>, ()> {
    let dump = rish_within(dex, DUMP_COMMAND, DUMP_TIMEOUT)
        .map(|dump| dump.replace('\r', "\n"))
        .map_err(|_| ())?;
    if !dump.contains("Package [") {
        return Err(());
    }
    let current = parse_dump(&dump, user);
    let mut refused: Vec<String> = suspend
        .iter()
        .filter(|name| !current.contains(*name))
        .cloned()
        .collect();
    refused.extend(
        unsuspend
            .iter()
            .filter(|name| current.contains(*name))
            .cloned(),
    );
    Ok(refused)
}

#[cfg(test)]
mod tests {
    use super::{commands, store_command};
    use std::collections::BTreeSet;

    #[test]
    fn one_command_per_side_carries_every_package() {
        let suspend = vec!["com.a".to_string(), "com.b".to_string()];
        let unsuspend = vec!["com.c".to_string()];
        assert_eq!(
            commands(151, &suspend, &unsuspend),
            [
                "cmd package suspend --user 151 com.a com.b",
                "cmd package unsuspend --user 151 com.c"
            ]
        );
        assert!(commands(151, &[], &[]).is_empty());
        assert_eq!(
            commands(0, &[], &unsuspend),
            ["cmd package unsuspend --user 0 com.c"]
        );
    }

    #[test]
    fn the_store_is_disabled_and_reenabled_on_its_own_command() {
        let locked: BTreeSet<String> = ["com.a".to_string(), "com.android.vending".to_string()]
            .into_iter()
            .collect();
        assert_eq!(
            store_command(0, &locked, Some((0, false))),
            ["pm disable-user --user 0 com.android.vending"]
        );
        // 이미 꺼져 있거나 서스펜드면 다시 부르지 않는다.
        assert!(store_command(0, &locked, Some((3, false))).is_empty());
        assert!(store_command(0, &locked, Some((1, true))).is_empty());
        // 목록에서 빠지면 서스펜드를 먼저 풀고, 비활성이면 켠다.
        let open: BTreeSet<String> = ["com.a".to_string()].into_iter().collect();
        assert_eq!(
            store_command(0, &open, Some((1, true))),
            ["cmd package unsuspend --user 0 com.android.vending"]
        );
        assert_eq!(
            store_command(0, &open, Some((3, false))),
            ["pm enable --user 0 com.android.vending"]
        );
        assert_eq!(
            store_command(0, &open, Some((3, true))),
            [
                "cmd package unsuspend --user 0 com.android.vending",
                "pm enable --user 0 com.android.vending"
            ]
        );
        // 이미 켜져 있거나 상태를 모르면 아무것도 하지 않는다.
        assert!(store_command(0, &open, Some((1, false))).is_empty());
        assert!(store_command(0, &locked, None).is_empty());
    }
}
