//! 재잠금 시 CLI 도구 정리. 앱은 스캔하지 않는다. Flatpak 샌드박스에서는 호스트
//! 프로세스가 보이지 않기 때문이다. 앱은 두 파일만 게시하고, 호스트 훅이 걸린
//! 대상 프로세스가 스스로 끝난다(`linux/host-hook/outerlockreap.c`).
//!
//! - `reap-targets`: 서버 카탈로그의 CLI 이름들. 훅은 이 목록에 있는 이름의
//!   프로세스에만 타이머를 건다. 목록이 바뀌면 훅이 다음 확인에서 따라간다.
//! - `reap-pending`: 이번 잠금의 마감 시각과 지금 잠긴 도구들.
//!
//! 흐름: 잠금으로 바뀌는 순간 알림을 띄우고 5분 뒤를 마감으로 적는다. 마감이
//! 지난 뒤 훅이 남긴 기록을 읽어 몇 개가 정리됐는지 알린다. 풀리면 지운다.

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
const TARGETS: &str = "reap-targets";
const PENDING: &str = "reap-pending";
const DONE: &str = "reap-done";

fn log(message: &str) {
    eprintln!("[outerlock] reap: {message}");
}

/// 한 번 관찰한다. 컨트롤러가 동기화할 때마다 부른다.
/// `targets`는 서버 카탈로그의 CLI 이름 전체, `blocked`는 지금 잠긴 CLI 이름이다.
pub fn observe(locked: bool, blocked: &[String], targets: &[String]) {
    let Some(directory) = crate::desktop::network::data_directory() else {
        return;
    };
    observe_in(&directory, locked, blocked, targets, now(), &|title, body| {
        crate::desktop::portal::notify_blocking(title, body)
    });
}

pub(crate) fn observe_in(
    directory: &Path,
    locked: bool,
    blocked: &[String],
    targets: &[String],
    now: u64,
    notify: &dyn Fn(&str, &str) -> bool,
) {
    // 대상 목록은 잠금 여부와 무관하게 항상 최신으로 둔다. 훅이 이 파일로
    // "이 프로세스를 봐야 하는지"를 판단하기 때문이다.
    if let Err(error) = write_targets(directory, targets) {
        log(&format!("대상 목록을 쓰지 못했다: {error}"));
    }
    if !locked || blocked.is_empty() {
        clear_pending(directory);
        return;
    }
    match read_pending(directory, now) {
        Pending::Armed(due) | Pending::Due(due) => report(directory, due, now, notify),
        Pending::None => arm(directory, blocked, now, notify),
    }
}

fn arm(directory: &Path, blocked: &[String], now: u64, notify: &dyn Fn(&str, &str) -> bool) {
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
        let body = format!("잠금 5분 뒤 CLI 정리: 종료 {count}개.");
        if !notify("Outerlock", &body) {
            log("정리 결과 알림 전달 실패");
        }
        clear_pending(directory);
        return;
    }
    if now >= due + QUIET_SECONDS {
        clear_pending(directory);
    }
}

fn clear_pending(directory: &Path) {
    let _ = fs::remove_file(directory.join(PENDING));
    let _ = fs::remove_file(directory.join(DONE));
}

enum Pending {
    Armed(u64),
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

fn write_pending(directory: &Path, boot: &str, due: u64, blocked: &[String]) -> io::Result<()> {
    let mut text = format!("boot {}\ndue {}\n", token(boot), due);
    for tool in blocked {
        text.push_str(&format!("tool {}\n", token(tool)));
    }
    write_atomic(directory, PENDING, &text)
}

fn write_targets(directory: &Path, targets: &[String]) -> io::Result<()> {
    let mut text = String::new();
    for target in targets {
        let name = token(target);
        if !name.is_empty() {
            text.push_str(&name);
            text.push('\n');
        }
    }
    write_atomic(directory, TARGETS, &text)
}

/// 훅이 그대로 읽는 값. 영숫자와 `_ + . -`만 남긴다. 이름에 공백이나 경로가
/// 섞여 들어오면 훅이 다른 프로세스를 보게 되므로 통째로 버린다.
fn token(value: &str) -> String {
    let valid = !value.is_empty()
        && value.len() < 64
        && value.chars().all(|c| {
            c.is_ascii_alphanumeric() || c == '_' || c == '+' || c == '.' || c == '-'
        });
    if valid { value.to_string() } else { String::new() }
}

/// 임시 파일에 쓴 뒤 이름을 바꿔 끼운다. 훅은 반쯤 쓰인 파일을 보지 않는다.
fn write_atomic(directory: &Path, leaf: &str, text: &str) -> io::Result<()> {
    fs::create_dir_all(directory)?;
    fs::set_permissions(directory, fs::Permissions::from_mode(0o700))?;
    let temporary = directory.join(format!("{leaf}.tmp"));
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
    fs::rename(&temporary, directory.join(leaf))?;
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

    fn names(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| value.to_string()).collect()
    }

    #[test]
    fn the_target_list_is_written_even_when_unlocked() {
        let scratch = Scratch::new("targets");
        let calls = std::cell::RefCell::new(Vec::new());
        observe_in(&scratch.0, false, &[], &names(&["vp", "pnpm"]), 1_000, &notified(&calls));
        let text = fs::read_to_string(scratch.0.join(TARGETS)).unwrap();
        assert_eq!(text, "vp\npnpm\n");
        assert!(!scratch.0.join(PENDING).exists());
    }

    #[test]
    fn a_new_lock_warns_and_writes_the_deadline() {
        let scratch = Scratch::new("arm");
        let calls = std::cell::RefCell::new(Vec::new());
        observe_in(
            &scratch.0,
            true,
            &names(&["vp"]),
            &names(&["vp", "pnpm"]),
            1_000,
            &notified(&calls),
        );
        let text = fs::read_to_string(scratch.0.join(PENDING)).unwrap();
        assert!(text.contains("due 1300"), "{text}");
        assert!(text.contains("tool vp"), "{text}");
        assert!(!text.contains("tool pnpm"), "{text}");
        assert_eq!(calls.borrow().len(), 1);
    }

    #[test]
    fn an_undelivered_warning_does_not_start_the_timer() {
        let scratch = Scratch::new("undelivered");
        observe_in(&scratch.0, true, &names(&["vp"]), &names(&["vp"]), 1_000, &|_, _| false);
        assert!(!scratch.0.join(PENDING).exists());
    }

    #[test]
    fn the_report_counts_what_the_hook_ended() {
        let scratch = Scratch::new("report");
        let calls = std::cell::RefCell::new(Vec::new());
        observe_in(&scratch.0, true, &names(&["vp"]), &names(&["vp"]), 1_000, &notified(&calls));
        fs::write(scratch.0.join(DONE), "vp 123 1400\n").unwrap();
        observe_in(&scratch.0, true, &names(&["vp"]), &names(&["vp"]), 1_400, &notified(&calls));
        let calls = calls.borrow();
        assert_eq!(calls.len(), 2);
        assert!(calls[1].contains("종료 1개"), "{}", calls[1]);
        assert!(!scratch.0.join(PENDING).exists());
    }

    #[test]
    fn unlocking_clears_the_wait_but_keeps_the_targets() {
        let scratch = Scratch::new("unlock");
        let calls = std::cell::RefCell::new(Vec::new());
        observe_in(&scratch.0, true, &names(&["vp"]), &names(&["vp"]), 1_000, &notified(&calls));
        observe_in(&scratch.0, false, &[], &names(&["vp"]), 1_010, &notified(&calls));
        assert!(!scratch.0.join(PENDING).exists());
        assert!(scratch.0.join(TARGETS).exists());
    }

    #[test]
    fn a_name_that_is_not_a_plain_command_is_dropped() {
        let scratch = Scratch::new("names");
        let calls = std::cell::RefCell::new(Vec::new());
        observe_in(
            &scratch.0,
            false,
            &[],
            &names(&["vp", "../evil", "a b", ""]),
            1_000,
            &notified(&calls),
        );
        assert_eq!(fs::read_to_string(scratch.0.join(TARGETS)).unwrap(), "vp\n");
    }
}
