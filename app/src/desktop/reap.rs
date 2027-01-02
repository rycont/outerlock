//! 재잠금 시 vp/pnpm 정리. 앱은 스캔하지 않는다. Flatpak 샌드박스에서는 호스트
//! 프로세스가 보이지 않기 때문이다. 앱은 "대기" 파일만 게시하고, 호스트 훅이 걸린
//! 대상 프로세스가 마감 뒤 스스로 종료한다(`linux/host-hook/outerlockreap.c`).
//!
//! 흐름: 잠금으로 바뀌는 순간 알림을 띄우고 5분 뒤를 마감으로 적는다. 마감이
//! 지난 뒤 훅이 남긴 기록을 읽어 몇 개가 정리됐는지 알린다. 풀리면 파일을 지운다.

use std::{
    fs,
    io::{self, Write},
    os::unix::fs::{OpenOptionsExt, PermissionsExt},
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};

/// 잠금이 걸린 뒤 대상이 스스로 끝나기까지의 시간(초). 옛 데몬과 같은 값이다.
const GRACE_SECONDS: u64 = 300;
/// 마감이 지나고 이만큼 더 지나도 훅이 아무 기록도 남기지 않으면 조용히 정리한다.
const QUIET_SECONDS: u64 = 60;
const TOOLS: [&str; 2] = ["vp", "pnpm"];
const PENDING: &str = "reap-pending";
const DONE: &str = "reap-done";

fn log(message: &str) {
    eprintln!("[outerlock] reap: {message}");
}

/// 잠금 상태를 한 번 관찰한다. 컨트롤러가 동기화할 때마다 부른다.
pub fn observe(locked: bool, cli: &[String]) {
    let Some(directory) = crate::desktop::network::data_directory() else {
        return;
    };
    observe_in(&directory, locked, cli, now(), &|title, body| {
        crate::desktop::portal::notify_blocking(title, body)
    });
}

/// 테스트가 디렉터리·시계·알림을 갈아 끼울 수 있는 형태.
pub(crate) fn observe_in(
    directory: &Path,
    locked: bool,
    cli: &[String],
    now: u64,
    notify: &dyn Fn(&str, &str) -> bool,
) {
    let blocked: Vec<&str> = TOOLS
        .iter()
        .copied()
        .filter(|tool| cli.iter().any(|name| name == tool))
        .collect();
    if !locked || blocked.is_empty() {
        clear(directory);
        return;
    }
    match read_pending(directory, now) {
        // 잠금 회차가 이미 적혀 있다. 마감이 지났으면 결과만 알린다.
        Pending::Armed(due) => report(directory, due, now, notify),
        Pending::Due(due) => report(directory, due, now, notify),
        Pending::None => arm(directory, &blocked, now, notify),
    }
}

fn arm(directory: &Path, blocked: &[&str], now: u64, notify: &dyn Fn(&str, &str) -> bool) {
    // 옛 동작: 알림이 실제로 전달된 뒤에만 5분을 센다.
    let body = format!(
        "잠금이 걸렸어요. 5분 뒤에도 켜져 있으면 종료돼요: {}",
        blocked.join(", ")
    );
    if !notify("Outerlock", &body) {
        log("경고 알림 전달 실패 · 정리 타이머를 걸지 않는다");
        return;
    }
    let Ok(boot) = boot_id() else {
        log("boot id를 읽지 못해 타이머를 걸지 않는다");
        return;
    };
    if let Err(error) = write_pending(directory, &boot, now + GRACE_SECONDS, blocked) {
        log(&format!("대기 파일을 쓰지 못했다: {error}"));
        return;
    }
    let _ = fs::remove_file(directory.join(DONE));
}

fn report(directory: &Path, due: u64, now: u64, notify: &dyn Fn(&str, &str) -> bool) {
    if now < due {
        return;
    }
    let done = fs::read_to_string(directory.join(DONE)).unwrap_or_default();
    let count = done.lines().filter(|line| !line.trim().is_empty()).count();
    if count > 0 {
        let body = format!("잠금 5분 뒤 vp/pnpm 정리: 종료 {count}개.");
        if !notify("Outerlock", &body) {
            log("정리 결과 알림 전달 실패");
        }
        clear(directory);
        return;
    }
    // 훅이 걸린 대상이 없었거나 아직 신호를 못 보냈다. 조용히 지나간다.
    if now >= due + QUIET_SECONDS {
        clear(directory);
    }
}

fn clear(directory: &Path) {
    let _ = fs::remove_file(directory.join(PENDING));
    let _ = fs::remove_file(directory.join(DONE));
}

enum Pending {
    /// 마감 전.
    Armed(u64),
    /// 마감이 지났다.
    Due(u64),
    None,
}

fn read_pending(directory: &Path, now: u64) -> Pending {
    let Ok(text) = fs::read_to_string(directory.join(PENDING)) else {
        return Pending::None;
    };
    let mut due = None;
    let mut boot = None;
    for line in text.lines() {
        if let Some(value) = line.strip_prefix("due ") {
            due = value.trim().parse::<u64>().ok();
        } else if let Some(value) = line.strip_prefix("boot ") {
            boot = Some(value.trim().to_string());
        }
    }
    let (Some(due), Some(boot)) = (due, boot) else {
        return Pending::None;
    };
    // 부팅이 바뀌었으면 지난 회차의 기록이다.
    if boot_id().map(|mine| mine != boot).unwrap_or(true) {
        return Pending::None;
    }
    if now < due {
        Pending::Armed(due)
    } else {
        Pending::Due(due)
    }
}

fn write_pending(directory: &Path, boot: &str, due: u64, blocked: &[&str]) -> io::Result<()> {
    fs::create_dir_all(directory)?;
    fs::set_permissions(directory, fs::Permissions::from_mode(0o700))?;
    let mut text = format!("boot {boot}\ndue {due}\n");
    for tool in blocked {
        text.push_str(&format!("tool {tool}\n"));
    }
    let temporary = directory.join(format!("{PENDING}.tmp"));
    {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(true)
            .mode(0o600)
            .open(&temporary)?;
        file.write_all(text.as_bytes())?;
        file.sync_all()?;
    }
    fs::rename(&temporary, directory.join(PENDING))?;
    Ok(())
}

fn boot_id() -> io::Result<String> {
    Ok(fs::read_to_string("/proc/sys/kernel/random/boot_id")?
        .trim()
        .to_string())
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    struct Scratch(PathBuf);

    impl Scratch {
        fn new(name: &str) -> Self {
            let path = std::env::temp_dir().join(format!(
                "outerlock-reap-{name}-{}-{}",
                std::process::id(),
                now()
            ));
            let _ = fs::remove_dir_all(&path);
            fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for Scratch {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn notified(calls: &std::cell::RefCell<Vec<String>>) -> impl Fn(&str, &str) -> bool + '_ {
        move |_, body| {
            calls.borrow_mut().push(body.to_string());
            true
        }
    }

    #[test]
    fn a_new_lock_warns_and_writes_the_deadline() {
        let scratch = Scratch::new("arm");
        let calls = std::cell::RefCell::new(Vec::new());
        observe_in(
            &scratch.0,
            true,
            &["vp".to_string(), "other".to_string()],
            1_000,
            &notified(&calls),
        );
        let text = fs::read_to_string(scratch.0.join(PENDING)).unwrap();
        assert!(text.contains("due 1300"), "{text}");
        assert!(text.contains("tool vp"), "{text}");
        assert!(!text.contains("tool pnpm"), "{text}");
        let calls = calls.borrow();
        assert_eq!(calls.len(), 1);
        assert!(calls[0].contains("5분 뒤"), "{}", calls[0]);
    }

    #[test]
    fn a_second_sync_does_not_restart_the_clock() {
        let scratch = Scratch::new("idempotent");
        let calls = std::cell::RefCell::new(Vec::new());
        observe_in(&scratch.0, true, &["pnpm".to_string()], 1_000, &notified(&calls));
        observe_in(&scratch.0, true, &["pnpm".to_string()], 1_100, &notified(&calls));
        let text = fs::read_to_string(scratch.0.join(PENDING)).unwrap();
        assert!(text.contains("due 1300"), "{text}");
        assert_eq!(calls.borrow().len(), 1);
    }

    #[test]
    fn an_undelivered_warning_does_not_start_the_timer() {
        let scratch = Scratch::new("undelivered");
        observe_in(&scratch.0, true, &["vp".to_string()], 1_000, &|_, _| false);
        assert!(!scratch.0.join(PENDING).exists());
    }

    #[test]
    fn the_report_counts_what_the_hook_ended() {
        let scratch = Scratch::new("report");
        let calls = std::cell::RefCell::new(Vec::new());
        observe_in(&scratch.0, true, &["vp".to_string()], 1_000, &notified(&calls));
        fs::write(scratch.0.join(DONE), "vp 123 1400\nvp 124 1401\n").unwrap();
        observe_in(&scratch.0, true, &["vp".to_string()], 1_400, &notified(&calls));
        let calls = calls.borrow();
        assert_eq!(calls.len(), 2);
        assert!(calls[1].contains("종료 2개"), "{}", calls[1]);
        assert!(!scratch.0.join(PENDING).exists());
        assert!(!scratch.0.join(DONE).exists());
    }

    #[test]
    fn unlocking_clears_the_wait() {
        let scratch = Scratch::new("unlock");
        let calls = std::cell::RefCell::new(Vec::new());
        observe_in(&scratch.0, true, &["vp".to_string()], 1_000, &notified(&calls));
        observe_in(&scratch.0, false, &[], 1_010, &notified(&calls));
        assert!(!scratch.0.join(PENDING).exists());
    }

    #[test]
    fn a_tool_that_is_not_blocked_writes_nothing() {
        let scratch = Scratch::new("unblocked");
        let calls = std::cell::RefCell::new(Vec::new());
        observe_in(
            &scratch.0,
            true,
            &["curl".to_string()],
            1_000,
            &notified(&calls),
        );
        assert!(!scratch.0.join(PENDING).exists());
        assert!(calls.borrow().is_empty());
    }
}
