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

/// The set the device may have to change: everything the server manages, plus
/// anything an open window names. A wildcard unlock names nothing, so the
/// catalog is what keeps the release set non-empty.
pub fn apply_scope(
    catalog: &BTreeSet<String>,
    open: &BTreeSet<String>,
) -> Vec<String> {
    catalog.union(open).cloned().collect()
}

/// 기기에 설치된 것만 남긴다. 목록에 있지만 지금은 없는 앱은 카탈로그에 그대로
/// 두고, 나중에 설치되면 그때 잠근다. 없는 패키지를 한 번에 넘기면 패키지
/// 관리자가 IllegalArgumentException으로 명령 전체를 거절한다.
pub fn retain_installed(names: &mut Vec<String>, installed: &BTreeSet<String>) {
    names.retain(|name| installed.contains(name));
}

#[cfg(test)]
mod tests {
    use super::*;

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
    fn a_wildcard_unlock_releases_what_the_catalog_names() {
        // The shape /unlock answers for a wildcard: no targets at all.
        let catalog: BTreeSet<String> = ["com.example.a", "com.example.b"]
            .into_iter()
            .map(str::to_string)
            .collect();
        let open: BTreeSet<String> = BTreeSet::new();
        let scope = apply_scope(&catalog, &open);
        assert_eq!(scope.len(), 2);
        let current: BTreeSet<String> = scope.iter().cloned().collect();
        let (suspend, unsuspend) = plan(&BTreeSet::new(), &current, None);
        assert!(suspend.is_empty());
        assert_eq!(unsuspend.len(), 2);
    }

    #[test]
    fn an_empty_list_releases_everything_that_is_still_down() {
        let desired: BTreeSet<String> = BTreeSet::new();
        let current: BTreeSet<String> = [
            "com.example.a",
            "com.example.b",
            "com.example.c",
        ]
        .into_iter()
        .map(str::to_string)
        .collect();
        let (suspend, unsuspend) = plan(&desired, &current, None);
        assert!(suspend.is_empty());
        assert_eq!(unsuspend.len(), 3);
    }

    #[test]
    fn a_package_the_phone_does_not_have_is_left_out_and_stays_in_the_catalog() {
        let desired: BTreeSet<String> = [
            "com.example.installed",
            "com.miraeasset.trade",
            "com.navercorp.navershopping",
        ]
        .into_iter()
        .map(str::to_string)
        .collect();
        let current: BTreeSet<String> = BTreeSet::new();
        let installed: BTreeSet<String> =
            ["com.example.installed".to_string()].into_iter().collect();
        let (mut suspend, mut unsuspend) = plan(&desired, &current, None);
        assert_eq!(suspend.len(), 3);
        retain_installed(&mut suspend, &installed);
        retain_installed(&mut unsuspend, &installed);
        assert_eq!(suspend, vec!["com.example.installed".to_string()]);
        assert!(unsuspend.is_empty());
        // 목록 자체는 그대로다: 나중에 설치되면 다음 apply가 잠근다.
        assert!(desired.contains("com.miraeasset.trade"));
    }
}
