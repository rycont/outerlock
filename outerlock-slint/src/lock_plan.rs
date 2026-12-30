//! 잠금 계획: 서버가 준 목록과 기기의 현재 서스펜드 상태를 비교한다.
//!
//! 목록은 "지금 잠겨야 하는 집합"이다. 전체 해제면 비어 있고, 부분 해제면 열린
//! 대상을 뺀 목록이다. 목록의 앱은 전부 서스펜드하고, 목록에 없는데 서스펜드된
//! 앱은 되돌린다. 판정에 네트워크나 프레임워크 호출은 필요 없다.

use std::collections::BTreeSet;

/// 안드로이드가 서스펜드를 거부하는 패키지(패키지 검증자). 서스펜드 대신 disable-user로 다룬다.
pub const PLAY_STORE: &str = "com.android.vending";

/// 셸 명령 문자열에 그대로 들어가므로 이름 문자만 통과시킨다. 검증이 아니라 주입 방지다.
pub fn safe(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 255
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_')
}

/// `User 0: ...` 줄을 유저 id와 나머지로 나눈다. 표기가 조금 달라도 읽는다.
pub fn user_line(line: &str) -> Option<(u32, &str)> {
    // 로마에 따라 앞에 표시가 붙기도 해서 줄 어디에 있든 찾는다.
    let line = line.trim();
    let rest = &line[line.find("User ")? + "User ".len()..];
    let rest = rest.trim_start();
    let end = rest.find(|c: char| !c.is_ascii_digit())?;
    let id = rest[..end].parse::<u32>().ok()?;
    let tail = rest[end..].trim_start().strip_prefix(':')?;
    Some((id, tail))
}

/// 덤프에 나온 유저 id 전부. 어느 프로필을 봐야 하는지 진단할 때 쓴다.
pub fn dump_user_ids(dump: &str) -> BTreeSet<u32> {
    dump.lines()
        .filter_map(|line| user_line(line.trim()).map(|(id, _)| id))
        .collect()
}

/// `dumpsys package` 덤프에서 한 유저의 서스펜드된 패키지만 읽는다.
///
/// 기기에는 보안 폴더 같은 다른 프로필이 함께 있고 그 프로필에도 `User N:` 줄이
/// 있으므로, 덤프에서 유저 id를 추측하지 않고 호출자가 자기 유저를 넘긴다.
pub fn parse_dump(dump: &str, user: u32) -> BTreeSet<String> {
    let mut current: Option<String> = None;
    let mut suspended = BTreeSet::new();
    for raw in dump.lines() {
        let line = raw.trim();
        if let Some(rest) = line.strip_prefix("Package [") {
            current = rest.split(']').next().map(str::to_string);
            continue;
        }
        let Some((id, tail)) = user_line(line) else {
            continue;
        };
        if !tail.contains("suspended=") || id != user {
            continue;
        }
        if tail.contains("suspended=true")
            && let Some(name) = &current
        {
            suspended.insert(name.clone());
        }
    }
    suspended
}

/// 이 유저에 설치된 패키지. 덤프에는 지웠지만 흔적이 남은 패키지도 실리므로
/// "Package [" 목록이 아니라 유저 상태 줄로 판단한다. 그 줄이 installed= 필드를
/// 싣지 않는 빌드도 있어서, 명시적으로 installed=false일 때만 제외한다 — 모르면
/// 설치된 것으로 본다. 잠금은 시도해서 거부되면 로그에 남지만, 빠뜨리면 조용히 풀린다.
pub fn installed_in_dump(dump: &str, user: u32) -> BTreeSet<String> {
    let mut current: Option<String> = None;
    let mut installed = BTreeSet::new();
    for raw in dump.lines() {
        let line = raw.trim();
        if let Some(rest) = line.strip_prefix("Package [") {
            current = rest.split(']').next().map(str::to_string);
            continue;
        }
        let Some((id, tail)) = user_line(line) else {
            continue;
        };
        if id != user {
            continue;
        }
        if let Some(name) = &current
            && !tail.contains("installed=false")
        {
            installed.insert(name.clone());
        }
    }
    installed
}

/// `dumpsys package` 덤프에서 한 유저의 한 패키지 (enabled, suspended). 덤프에 없으면 None(모름).
/// enabled: 0 기본, 1 사용, 2 사용 안 함, 3 사용자가 끔(disable-user), 4 미사용 전까지 끔.
pub fn store_state(dump: &str, user: u32, package: &str) -> Option<(i32, bool)> {
    let mut current: Option<&str> = None;
    for raw in dump.lines() {
        let line = raw.trim();
        if let Some(rest) = line.strip_prefix("Package [") {
            current = rest.split(']').next();
            continue;
        }
        if current != Some(package) {
            continue;
        }
        let Some((id, tail)) = user_line(line) else {
            continue;
        };
        if id != user {
            continue;
        }
        let fields = tail.split_whitespace();
        let enabled = fields
            .clone()
            .find_map(|field| field.strip_prefix("enabled="))
            .and_then(|value| value.parse::<i32>().ok());
        let suspended = tail.contains("suspended=true");
        if let Some(enabled) = enabled {
            return Some((enabled, suspended));
        }
    }
    None
}

/// (서스펜드할 목록, 되돌릴 목록). 자기 자신과 셸에 넣을 수 없는 이름은 뺀다.
/// 스토어는 여기 넣지 않는다 — 서스펜드가 거부되고, 켜고 끄는 일은 disable-user가 맡는다.
pub fn plan(
    desired: &BTreeSet<String>,
    current: &BTreeSet<String>,
    own: Option<&str>,
) -> (Vec<String>, Vec<String>) {
    let wanted: BTreeSet<&String> = desired
        .iter()
        .filter(|name| Some(name.as_str()) != own && safe(name) && name.as_str() != PLAY_STORE)
        .collect();
    // 목록은 "지금 잠겨야 하는 집합"이므로 현재 상태와 무관하게 전부 내린다.
    let suspend = wanted.iter().map(|name| (*name).clone()).collect();
    let unsuspend = current
        .iter()
        .filter(|name| !wanted.contains(name))
        .filter(|name| Some(name.as_str()) != own && safe(name) && name.as_str() != PLAY_STORE)
        .cloned()
        .collect();
    (suspend, unsuspend)
}

#[cfg(test)]
mod tests {
    use super::*;

    const DUMP: &str = r#"
Database versions:
  Packages:
    Package [com.example.locked] (1a2b3c):
      userId=10123
      pkg=Package{abc com.example.locked}
      User 0: ceDataInode=0 installed=true hidden=false suspended=true stopped=false notLaunched=false enabled=0
      User 151: ceDataInode=0 installed=true hidden=false suspended=false stopped=false notLaunched=false enabled=0
    Package [com.example.free] (4d5e6f):
      userId=10124
      User 0: ceDataInode=0 installed=true hidden=false suspended=false stopped=false notLaunched=false enabled=0
    Package [com.example.profile] (99aa88):
      userId=10126
      User 0: ceDataInode=0 installed=true hidden=false suspended=false stopped=false notLaunched=false enabled=0
      User 151: ceDataInode=0 installed=true hidden=false suspended=true stopped=false notLaunched=false enabled=0
    Package [dev.rycont.outerlock] (778899):
      userId=10125
      User 0: ceDataInode=0 installed=true hidden=false suspended=false stopped=false notLaunched=false enabled=0
"#;

    #[test]
    fn only_the_asked_users_suspended_packages_are_named() {
        assert_eq!(
            parse_dump(DUMP, 0).into_iter().collect::<Vec<_>>(),
            vec!["com.example.locked".to_string()]
        );
        // 보안 폴더 같은 다른 프로필의 서스펜드는 이 기기의 잠금이 아니다.
        assert_eq!(
            parse_dump(DUMP, 151).into_iter().collect::<Vec<_>>(),
            vec!["com.example.profile".to_string()]
        );
    }

    #[test]
    fn the_user_line_is_read_however_the_spacing_sits() {
        assert_eq!(user_line("User 0: ceDataInode=0"), Some((0, " ceDataInode=0")));
        assert_eq!(user_line("User  151 : x"), Some((151, " x")));
        assert_eq!(user_line("User 0"), None);
        assert_eq!(user_line("userId=10123"), None);
    }

    #[test]
    fn a_profile_line_is_found_wherever_it_sits() {
        assert_eq!(user_line("* User 0: enabled=0"), Some((0, " enabled=0")));
        assert_eq!(user_line("x User 12 : y"), Some((12, " y")));
        assert_eq!(user_line("Package [com.example] (aa):"), None);
    }

    #[test]
    fn the_user_ids_in_a_dump_are_listed_for_diagnosis() {
        assert_eq!(
            dump_user_ids(DUMP).into_iter().collect::<Vec<_>>(),
            vec![0, 151]
        );
    }

    #[test]
    fn a_suspended_line_without_the_equal_sign_still_parses_the_user() {
        let dump = "    Package [com.example.one] (aa):\n      User 0: installed=true suspended=true\n";
        assert_eq!(
            parse_dump(dump, 0).into_iter().collect::<Vec<_>>(),
            vec!["com.example.one".to_string()]
        );
    }

    #[test]
    fn a_dump_without_package_blocks_names_nothing() {
        assert!(parse_dump("Database versions:\n  Packages:\n", 0).is_empty());
    }

    #[test]
    fn the_store_never_joins_the_suspend_batch_and_is_read_from_the_dump() {
        let desired: BTreeSet<String> = [PLAY_STORE, "com.example.locked"]
            .into_iter()
            .map(str::to_string)
            .collect();
        let (suspend, unsuspend) = plan(&desired, &BTreeSet::new(), None);
        assert_eq!(suspend, vec!["com.example.locked".to_string()]);
        assert!(unsuspend.is_empty());
        // 덤프에 스토어가 서스펜드로 적혀 있어도 되돌릴 목록에 넣지 않는다.
        let suspended: BTreeSet<String> = [PLAY_STORE.to_string()].into_iter().collect();
        assert!(plan(&BTreeSet::new(), &suspended, None).1.is_empty());
        let dump = "    Package [com.android.vending] (aa):\n      User 0: installed=true suspended=false enabled=3\n";
        assert_eq!(store_state(dump, 0, PLAY_STORE), Some((3, false)));
        assert_eq!(store_state(dump, 151, PLAY_STORE), None);
        assert_eq!(store_state(DUMP, 0, PLAY_STORE), None);
        let suspended = "    Package [com.android.vending] (aa):\n      User 0: installed=true suspended=true enabled=1\n";
        assert_eq!(store_state(suspended, 0, PLAY_STORE), Some((1, true)));
    }

    #[test]
    fn the_plan_suspends_the_list_and_restores_only_what_is_left_over() {
        let desired: BTreeSet<String> = [
            "com.example.locked",
            "com.example.new",
            "dev.rycont.outerlock",
        ]
        .into_iter()
        .map(str::to_string)
        .collect();
        let current: BTreeSet<String> = ["com.example.locked", "com.example.old"]
            .into_iter()
            .map(str::to_string)
            .collect();
        let (suspend, unsuspend) = plan(&desired, &current, Some("dev.rycont.outerlock"));
        assert_eq!(
            suspend,
            vec!["com.example.locked".to_string(), "com.example.new".to_string()]
        );
        assert_eq!(unsuspend, vec!["com.example.old".to_string()]);
    }

    #[test]
    fn the_own_package_and_unsafe_names_never_reach_the_shell() {
        let desired: BTreeSet<String> = ["dev.rycont.outerlock", "com.example; reboot"]
            .into_iter()
            .map(str::to_string)
            .collect();
        let current: BTreeSet<String> = ["com.example; reboot".to_string()].into_iter().collect();
        let (suspend, unsuspend) = plan(&desired, &current, Some("dev.rycont.outerlock"));
        assert!(suspend.is_empty());
        assert!(unsuspend.is_empty());
    }

    #[test]
    fn a_leftover_package_is_not_installed() {
        let dump = "Package [com.a]\n  User 0: installed=true hidden=false suspended=true\nPackage [com.gone]\n  User 0: installed=false hidden=false suspended=false\n";
        let installed = installed_in_dump(dump, 0);
        assert!(installed.contains("com.a"));
        assert!(!installed.contains("com.gone"));
        // 다른 프로필의 상태 줄은 이 프로필의 판단에 쓰지 않는다.
        let other = "Package [com.b]\n  User 0: installed=false\n  User 151: installed=true\n";
        assert!(installed_in_dump(other, 0).is_empty());
        assert!(installed_in_dump(other, 151).contains("com.b"));
    }
}
