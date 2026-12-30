//! 호스트 정책 스냅샷. 샌드박스 밖의 preload 리더가 읽는 잠금 결정을 원자적으로 게시한다.
//!
//! 앱은 데이터만 게시한다. 이 파일을 읽는 쪽이 실제로 적용했는지는 앱이 주장하지 않는다.
//! 스냅샷 게시에 실패하면 이전 스냅샷을 그대로 두며, 오류를 해제로 해석하지 않는다.

use crate::model::LockState;
use std::{
    fs::{self, OpenOptions},
    io::{self, Write},
    os::unix::fs::{OpenOptionsExt, PermissionsExt, symlink},
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

/// 홈 디렉터리 아래 정책 디렉터리 이름. 리더의 기본 경로와 같아야 한다.
const DIRECTORY: &str = "outerlock-policy";
/// 읽는 쪽이 진행 중일 수 있으니 이전 세대는 하루 동안 남긴다.
const KEEP_SECONDS: u64 = 86_400;

struct Snapshot {
    status: String,
    rules: String,
    denied: String,
}

impl Snapshot {
    fn from_state(state: &LockState, now: u64) -> Self {
        // /locked는 부분 해제까지 반영된 최종 집합이다. 시각으로 상태를 다시 만들지 않는다.
        let mut names = state.cli.clone();
        names.sort();
        names.dedup();
        Self {
            status: format!("{now} {}\n", if state.locked { "locked" } else { "unlocked" }),
            rules: lines(&state.rules),
            denied: lines(&names),
        }
    }
}

fn lines(values: &[String]) -> String {
    if values.is_empty() {
        String::new()
    } else {
        format!("{}\n", values.join("\n"))
    }
}

/// 게시 위치. Flatpak은 XDG_DATA_HOME을 주고, 그 밖에서는 홈의 표준 자리를 쓴다.
pub fn data_directory() -> Option<PathBuf> {
    let root = std::env::var_os("XDG_DATA_HOME")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("HOME")
                .filter(|value| !value.is_empty())
                .map(|home| PathBuf::from(home).join(".local/share"))
        })?;
    Some(root.join(DIRECTORY))
}

pub fn publish(state: &LockState) -> io::Result<()> {
    let directory = data_directory()
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "no data directory"))?;
    publish_in(&directory, &Snapshot::from_state(state, now()), now())
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_secs())
        .unwrap_or_default()
}

fn publish_in(directory: &Path, snapshot: &Snapshot, now: u64) -> io::Result<()> {
    fs::create_dir_all(directory)?;
    if !fs::symlink_metadata(directory)?.is_dir() {
        return Err(io::Error::other("policy directory is not a directory"));
    }
    fs::set_permissions(directory, fs::Permissions::from_mode(0o700))?;
    let current = directory.join("current");
    let previous = match fs::read_link(&current) {
        Ok(target) => Some(target),
        Err(error) if error.kind() == io::ErrorKind::NotFound => None,
        Err(error) => return Err(error),
    };
    if let Some(name) = previous.as_deref() {
        if !generation(name) {
            return Err(io::Error::other("current is not a generation"));
        }
        if unchanged(&directory.join(name), snapshot) {
            return Ok(());
        }
    }
    let name = format!("gen-{}", uuid::Uuid::new_v4());
    let staging = directory.join(&name);
    let pending = directory.join(format!(".next-{name}"));
    fs::create_dir(&staging)?;
    fs::set_permissions(&staging, fs::Permissions::from_mode(0o700))?;
    let written = (|| {
        write(&staging.join("outerlock.status"), &snapshot.status)?;
        write(&staging.join("outerlock.net-rules"), &snapshot.rules)?;
        write(&staging.join("outerlock.exec-deny"), &snapshot.denied)?;
        symlink(&name, &pending)?;
        // current는 심볼릭 링크 하나이므로 교체가 원자적이다.
        fs::rename(&pending, &current)
    })();
    if written.is_err() {
        let _ = fs::remove_file(&pending);
        let _ = fs::remove_dir_all(&staging);
    }
    written?;
    prune(directory, &name, previous.as_deref(), now);
    Ok(())
}

fn write(path: &Path, contents: &str) -> io::Result<()> {
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)?;
    file.write_all(contents.as_bytes())
}

fn unchanged(directory: &Path, snapshot: &Snapshot) -> bool {
    if !fs::symlink_metadata(directory).is_ok_and(|meta| meta.is_dir()) {
        return false;
    }
    let same = |leaf: &str, expected: &str| {
        fs::read_to_string(directory.join(leaf)).is_ok_and(|text| text == expected)
    };
    same("outerlock.status", &snapshot.status)
        && same("outerlock.net-rules", &snapshot.rules)
        && same("outerlock.exec-deny", &snapshot.denied)
}

fn generation(name: &Path) -> bool {
    let Some(name) = name.file_name().and_then(|value| value.to_str()) else {
        return false;
    };
    let Some(rest) = name.strip_prefix("gen-") else {
        return false;
    };
    rest.len() == 36
        && rest
            .bytes()
            .all(|c| c.is_ascii_hexdigit() || c == b'-')
}

fn prune(directory: &Path, keep: &str, previous: Option<&Path>, now: u64) {
    let Ok(entries) = fs::read_dir(directory) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let path = entry.path();
        if !generation(Path::new(&name)) || name == keep {
            continue;
        }
        if previous.is_some_and(|prev| prev.file_name() == Some(name.as_os_str())) {
            continue;
        }
        let old = fs::symlink_metadata(&path)
            .and_then(|meta| meta.modified())
            .ok()
            .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
            .is_some_and(|time| time.as_secs() + KEEP_SECONDS < now);
        if old {
            let _ = fs::remove_dir_all(&path);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;

    fn state(locked: bool, cli: &[&str], rules: &[&str]) -> LockState {
        LockState {
            locked,
            packages: BTreeSet::new(),
            cli: cli.iter().map(|name| name.to_string()).collect(),
            rules: rules.iter().map(|rule| rule.to_string()).collect(),
        }
    }

    struct Temp(PathBuf);
    impl Temp {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!("outerlock-policy-{}", uuid::Uuid::new_v4()));
            Self(path)
        }
    }
    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn current(directory: &Path) -> PathBuf {
        directory.join(fs::read_link(directory.join("current")).unwrap())
    }

    #[test]
    fn publishes_the_final_decision_where_the_host_reader_looks() {
        let temp = Temp::new();
        let directory = temp.0.join("outerlock-policy");
        let snapshot = Snapshot::from_state(
            &state(true, &["pnpm", "vp"], &["block program pnpm"]),
            1_700_000_000,
        );
        publish_in(&directory, &snapshot, 1_700_000_000).unwrap();
        let generation = current(&directory);
        assert_eq!(
            fs::read_to_string(generation.join("outerlock.status")).unwrap(),
            "1700000000 locked\n"
        );
        assert_eq!(
            fs::read_to_string(generation.join("outerlock.exec-deny")).unwrap(),
            "pnpm\nvp\n"
        );
        assert_eq!(
            fs::read_to_string(generation.join("outerlock.net-rules")).unwrap(),
            "block program pnpm\n"
        );
        // 리더는 소유자만 쓸 수 있는 파일만 신뢰한다.
        let file = fs::metadata(generation.join("outerlock.exec-deny"))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(file, 0o600);
        let directory_mode = fs::metadata(&directory).unwrap().permissions().mode() & 0o777;
        assert_eq!(directory_mode, 0o700);
        assert!(fs::symlink_metadata(directory.join("current")).unwrap().is_symlink());
    }

    #[test]
    fn an_unchanged_decision_does_not_publish_a_new_generation() {
        let temp = Temp::new();
        let directory = temp.0.join("outerlock-policy");
        let snapshot = Snapshot::from_state(&state(true, &["pnpm"], &[]), 1);
        publish_in(&directory, &snapshot, 1).unwrap();
        let first = current(&directory);
        publish_in(&directory, &snapshot, 1).unwrap();
        assert_eq!(current(&directory), first);
        assert_eq!(fs::read_dir(&directory).unwrap().count(), 2);
    }

    #[test]
    fn a_new_decision_swaps_current_and_keeps_the_previous_generation_readable() {
        let temp = Temp::new();
        let directory = temp.0.join("outerlock-policy");
        publish_in(
            &directory,
            &Snapshot::from_state(&state(true, &["pnpm"], &[]), 1),
            1,
        )
        .unwrap();
        let first = current(&directory);
        publish_in(
            &directory,
            &Snapshot::from_state(&state(false, &[], &[]), 2),
            2,
        )
        .unwrap();
        let second = current(&directory);
        assert_ne!(first, second);
        assert_eq!(
            fs::read_to_string(second.join("outerlock.status")).unwrap(),
            "2 unlocked\n"
        );
        assert_eq!(fs::read_to_string(second.join("outerlock.exec-deny")).unwrap(), "");
        assert_eq!(
            fs::read_to_string(first.join("outerlock.exec-deny")).unwrap(),
            "pnpm\n"
        );
    }

    #[test]
    fn a_bad_current_entry_is_reported_instead_of_overwritten() {
        let temp = Temp::new();
        let directory = temp.0.join("outerlock-policy");
        fs::create_dir_all(&directory).unwrap();
        symlink("elsewhere", directory.join("current")).unwrap();
        let snapshot = Snapshot::from_state(&state(false, &[], &[]), 1);
        assert!(publish_in(&directory, &snapshot, 1).is_err());
    }
}
