//! 호스트 훅 등록 확인. 앱은 호스트의 `/etc/ld.so.preload`를 직접 읽을 수 없으므로,
//! 포털로 그 파일을 골라 받은 사본에서 **정확히 한 줄**이 있는지만 확인한다.
//!
//! 이 파일이 확인하는 것은 글자뿐이다. 라이브러리의 출처·설치·실행을 보증하지 않고,
//! 호스트 링크가 그 라이브러리를 가리키는지도 확인하지 않는다. 그래서 화면도
//! "확인했다"가 아니라 "항목을 찾았다/못 찾았다"로 말한다.

/// 앱 id와 기본 시스템 설치 경로. 다른 배치에서는 안내를 제공하지 않는다.
const APP: &str = "dev.rycont.Outerlock";
const BASE: &str = "/var/lib/flatpak/app/dev.rycont.Outerlock/x86_64/master";
/// `/etc/ld.so.preload`에 들어가야 하는 정확한 한 줄.
pub const ENTRY: &str = "/var/lib/flatpak/app/dev.rycont.Outerlock/x86_64/master/active/files/share/outerlock/host-hook/outerlockexec.so";
/// 확인 대상 호스트 파일.
pub const HOST_FILE: &str = "/etc/ld.so.preload";
/// 그 파일이 없을 때만 쓰는 명령. 덮어쓰지 않는다(`set -C`).
pub const CREATE_COMMAND: &str = "sudo sh -c 'set -C; umask 022; : > /etc/ld.so.preload'";
/// 설정 파일 최대 크기. 이보다 크면 읽지 않는다.
pub const MAX_BYTES: usize = 64 * 1024;

/// 확인 결과. `Unverified`는 "확인하지 못했다"이지 "없다"가 아니다.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Verdict {
    #[default]
    Unverified,
    Cancelled,
    WrongFile,
    FileNotRead,
    /// 사용자가 "설정 파일이 없다"고 알려 줬다. 없는 것을 확인한 것은 아니다.
    ReportedNoConfig,
    EntryAbsent,
    OtherHookEntry,
    EntryPresent,
    PreviousEntryPresent,
}

impl Verdict {
    /// 파일을 읽으려 했지만 결과를 못 받았으면 "읽지 못했다"로 남긴다.
    pub fn after_read_attempt(self) -> Self {
        if self == Verdict::Unverified {
            Verdict::FileNotRead
        } else {
            self
        }
    }

    /// 30초 지난 "없다"는 신선하지 않다. 찾은 것은 그대로 둔다.
    pub fn after_snapshot_expiry(self) -> Self {
        match self {
            Verdict::EntryPresent | Verdict::PreviousEntryPresent => self,
            _ => Verdict::Unverified,
        }
    }

    /// 화면에 띄울 문구. `EntryPresent`는 카드를 감춘다.
    pub fn message(self) -> Option<&'static str> {
        Some(match self {
            Verdict::Unverified => "호스트 설정 파일에서 CLI·네트워크 차단 등록 항목을 확인할 수 있어요.",
            Verdict::Cancelled => "파일 확인을 취소했어요. 확인하려면 호스트 설정 파일을 다시 선택하세요.",
            Verdict::FileNotRead => "호스트 설정 파일을 읽지 못했어요. 실제 /etc/ld.so.preload를 다시 선택하세요.",
            Verdict::ReportedNoConfig => "호스트 설정 파일 만들기",
            Verdict::WrongFile => "호스트의 /etc/ld.so.preload 파일을 확인하지 못했어요.",
            Verdict::EntryAbsent => "호스트 설정 파일에 지정된 시스템 등록 항목이 없어요.",
            Verdict::OtherHookEntry => {
                "다른 Outerlock 훅 항목이 있어요. 새 줄을 추가하지 말고 기존 등록을 먼저 확인하세요."
            }
            Verdict::EntryPresent => return None,
            Verdict::PreviousEntryPresent => "마지막 확인에서 CLI·네트워크 차단 등록 항목을 찾았어요.",
        })
    }
}

/// 등록 한 줄을 언제 보여 줄지. 시스템 설치 안내가 가능하고, 확인 중이 아니고,
/// 방금 읽은 파일에서 항목이 없었을 때만이다.
pub fn registration_line(guidance: bool, checking: bool, verdict: Verdict) -> Option<&'static str> {
    (guidance && !checking && verdict == Verdict::EntryAbsent).then_some(ENTRY)
}

/// 설정 파일이 없을 때의 생성 명령. 같은 조건에서만 보여 준다.
pub fn creation_command(guidance: bool, checking: bool, verdict: Verdict) -> Option<&'static str> {
    (guidance && !checking && verdict == Verdict::ReportedNoConfig).then_some(CREATE_COMMAND)
}

/// 확인 카드를 띄울지. 항목을 실제로 찾았을 때만 감춘다.
pub fn shows_card(verdict: Verdict) -> bool {
    verdict != Verdict::EntryPresent
}

/// glibc는 이 파일을 콜론·공백·탭·개행으로 나누고 `#` 뒤를 주석으로 본다.
/// 그 규칙 그대로 한 줄을 찾는다. CR은 구분자가 아니다.
pub fn contents(bytes: &[u8]) -> Verdict {
    if bytes.len() > MAX_BYTES || bytes.contains(&0) {
        return Verdict::Unverified;
    }
    let text = String::from_utf8_lossy(bytes);
    let mut other_hook = false;
    for line in text.split('\n') {
        let body = line.split('#').next().unwrap_or("");
        for entry in body.split([':', ' ', '\t']) {
            if entry.is_empty() {
                continue;
            }
            if entry == ENTRY {
                return Verdict::EntryPresent;
            }
            if entry.rsplit('/').next() == Some("outerlockexec.so") {
                other_hook = true;
            }
        }
    }
    if other_hook {
        Verdict::OtherHookEntry
    } else {
        Verdict::EntryAbsent
    }
}

/// `/.flatpak-info`가 기본 시스템 설치 모양인지. 사용자 설치·오버라이드·다른 브랜치는
/// 안내 대상이 아니다.
pub fn default_system_layout(text: &str) -> bool {
    if text.len() > 16384 {
        return false;
    }
    let mut section = "";
    let mut application_name: Option<&str> = None;
    let mut commit: Option<&str> = None;
    let mut arch: Option<&str> = None;
    let mut branch: Option<&str> = None;
    let mut app_path: Option<&str> = None;
    let mut original_path = false;
    let mut duplicated = false;
    for raw in text.lines() {
        let line = raw.trim();
        if line.starts_with('[') && line.ends_with(']') {
            section = &line[1..line.len() - 1];
            continue;
        }
        if section != "Application" && section != "Instance" {
            continue;
        }
        let Some((key, value)) = line.split_once('=') else {
            continue;
        };
        let slot = match (section, key) {
            ("Application", "name") => &mut application_name,
            ("Instance", "app-commit") => &mut commit,
            ("Instance", "arch") => &mut arch,
            ("Instance", "branch") => &mut branch,
            ("Instance", "app-path") => &mut app_path,
            ("Instance", "original-app-path") => {
                original_path = true;
                continue;
            }
            _ => continue,
        };
        if slot.replace(value).is_some() {
            duplicated = true;
        }
    }
    if duplicated || original_path {
        return false;
    }
    let Some(commit) = commit else {
        return false;
    };
    if !is_deployment_id(commit) {
        return false;
    }
    application_name == Some(APP)
        && arch == Some("x86_64")
        && branch == Some("master")
        && app_path == Some(&format!("{BASE}/{commit}/files"))
}

fn is_deployment_id(value: &str) -> bool {
    value.len() == 64 && value.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
}

/// Flatpak이 보여 주는 소유자 id. 커널은 우리 UID 네임스페이스 기준으로 알려 준다.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct UidView {
    ranges: Vec<(u64, u64, u64)>,
    overflow: u64,
    own: u64,
}

impl UidView {
    /// `/proc/self/uid_map`, `/proc/sys/kernel/overflowuid`, 우리 uid로 만든다.
    pub fn parse(uid_map: &str, overflow: u64, own: u64) -> Option<Self> {
        const LAST: u64 = 4_294_967_294;
        if uid_map.len() > 65536 || overflow == 0 || overflow > LAST || own > LAST {
            return None;
        }
        let mut ranges = Vec::new();
        for line in uid_map.lines().map(str::trim).filter(|line| !line.is_empty()) {
            let numbers: Vec<u64> = line
                .split([' ', '\t'])
                .filter(|part| !part.is_empty())
                .map(|part| part.parse::<u64>().ok())
                .collect::<Option<Vec<_>>>()?;
            if numbers.len() != 3 {
                return None;
            }
            let (inside, parent, count) = (numbers[0], numbers[1], numbers[2]);
            if inside > LAST || parent > LAST || count == 0 || count - 1 > LAST - inside || count - 1 > LAST - parent {
                return None;
            }
            ranges.push((inside, parent, count));
        }
        if !ranges.iter().any(|&(inside, _, count)| own >= inside && own - inside < count) {
            return None;
        }
        Some(Self {
            ranges,
            overflow,
            own,
        })
    }

    /// 앱 페이로드는 읽기 전용 마운트에 있고, 소유자는 root이거나(맵에 있으면)
    /// Flatpak이 매핑하지 못한 overflow id다. overflow id는 "root 소유"의 증거가
    /// 아니므로 화면은 여전히 호스트에서 확인하라고 말한다.
    pub fn permits_on_read_only_app_mount(&self, uid: u64, read_only: bool) -> bool {
        if !read_only || uid == self.own {
            return false;
        }
        if uid == 0 {
            return self
                .ranges
                .iter()
                .any(|&(inside, parent, _)| inside == 0 && parent == 0);
        }
        uid == self.overflow
            && !self
                .ranges
                .iter()
                .any(|&(inside, _, count)| {
                    let contains = |value: u64| value >= inside && value - inside < count;
                    contains(0) || contains(self.overflow)
                })
    }
}

/// 포털이 돌려준 `file://` 주소에서 문서 id를 꺼낸다. 공식 마운트나 옛 별칭 아래의
/// `.../<id>/ld.so.preload` 모양만 받는다.
pub fn selection_from_uri(uri: &str, official_mount: &str) -> Option<(String, String)> {
    let path = uri.strip_prefix("file://")?;
    if path.contains('?') || path.contains('#') || !path.starts_with('/') {
        return None;
    }
    let path = path.to_string();
    for mount in [official_mount.to_string(), "/run/flatpak/doc".to_string()] {
        let Some(rest) = path.strip_prefix(&format!("{mount}/")) else {
            continue;
        };
        let mut parts = rest.split('/');
        let (Some(id), Some(name), None) = (parts.next(), parts.next(), parts.next()) else {
            continue;
        };
        if name != "ld.so.preload" || !valid_document_id(id) {
            continue;
        }
        return Some((mount, id.to_string()));
    }
    None
}

/// 포털 문서 id로 받아들일 모양(불투명한 한 조각).
pub fn valid_document_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_parser_matches_only_the_exact_entry() {
        assert_eq!(contents(ENTRY.as_bytes()), Verdict::EntryPresent);
        assert_eq!(contents(format!("{ENTRY}\n").as_bytes()), Verdict::EntryPresent);
        assert_eq!(contents(format!("  {ENTRY}  ").as_bytes()), Verdict::EntryPresent);
        // 주석은 항목이 아니다.
        assert_eq!(contents(format!("# {ENTRY}\n").as_bytes()), Verdict::EntryAbsent);
        // 이름이 같은 다른 경로도 항목이 아니다.
        assert_eq!(
            contents(b"/usr/local/lib/outerlockexec.so\n"),
            Verdict::OtherHookEntry
        );
        assert_eq!(contents(b"/usr/local/lib/other.so\n"), Verdict::EntryAbsent);
        assert_eq!(contents(b""), Verdict::EntryAbsent);
    }

    #[test]
    fn a_file_that_cannot_be_judged_is_not_an_absence() {
        assert_eq!(contents(&[0u8, 1, 2]), Verdict::Unverified);
        assert_eq!(contents(&vec![b'a'; MAX_BYTES + 1]), Verdict::Unverified);
    }

    #[test]
    fn only_the_unmodified_system_layout_is_a_hint() {
        let commit = "a".repeat(64);
        let good = format!(
            "[Application]\nname={APP}\n\n[Instance]\napp-commit={commit}\narch=x86_64\nbranch=master\napp-path={BASE}/{commit}/files\n"
        );
        assert!(default_system_layout(&good));
        assert!(!default_system_layout(&good.replace("branch=master", "branch=beta")));
        assert!(!default_system_layout(&format!("{good}original-app-path=/tmp/x\n")));
        assert!(!default_system_layout(&good.replace("arch=x86_64", "arch=aarch64")));
        assert!(!default_system_layout(&good.replace(&commit, "not-a-commit")));
        assert!(!default_system_layout(&good.replace(APP, "dev.rycont.Other")));
    }

    #[test]
    fn the_overflow_owner_only_counts_when_root_is_unmapped() {
        // root와 overflow가 모두 맵에 없을 때만 overflow id가 근거가 된다.
        let view = UidView::parse("1 100000 1000\n", 65534, 1).unwrap();
        assert!(view.permits_on_read_only_app_mount(65534, true));
        assert!(!view.permits_on_read_only_app_mount(65534, false));
        assert!(!view.permits_on_read_only_app_mount(1, true));
        // root가 맵에 있으면 overflow id는 근거가 아니다.
        let mapped = UidView::parse("0 0 1\n1 100000 1000\n", 65534, 1).unwrap();
        assert!(!mapped.permits_on_read_only_app_mount(65534, true));
        assert!(mapped.permits_on_read_only_app_mount(0, true));
        assert!(UidView::parse("garbage\n", 65534, 1).is_none());
    }

    #[test]
    fn the_line_and_the_command_appear_only_where_they_belong() {
        assert_eq!(registration_line(true, false, Verdict::EntryAbsent), Some(ENTRY));
        assert_eq!(registration_line(true, true, Verdict::EntryAbsent), None);
        assert_eq!(registration_line(false, false, Verdict::EntryAbsent), None);
        assert_eq!(registration_line(true, false, Verdict::Unverified), None);
        assert_eq!(
            creation_command(true, false, Verdict::ReportedNoConfig),
            Some(CREATE_COMMAND)
        );
        assert_eq!(creation_command(true, false, Verdict::EntryAbsent), None);
    }

    #[test]
    fn a_found_entry_hides_the_card_and_does_not_expire() {
        assert!(!shows_card(Verdict::EntryPresent));
        assert!(shows_card(Verdict::EntryAbsent));
        assert_eq!(
            Verdict::EntryPresent.after_snapshot_expiry(),
            Verdict::EntryPresent
        );
        assert_eq!(Verdict::EntryAbsent.after_snapshot_expiry(), Verdict::Unverified);
        assert_eq!(Verdict::Unverified.after_read_attempt(), Verdict::FileNotRead);
    }

    #[test]
    fn only_the_expected_document_shape_reaches_the_reader() {
        let mount = "/run/user/1000/doc";
        assert_eq!(
            selection_from_uri(&format!("file://{mount}/abc123/ld.so.preload"), mount),
            Some((mount.to_string(), "abc123".to_string()))
        );
        assert!(selection_from_uri(&format!("file://{mount}/abc123/other.conf"), mount).is_none());
        assert!(selection_from_uri(&format!("file://{mount}/abc123/sub/ld.so.preload"), mount).is_none());
        assert!(selection_from_uri(&format!("file://{mount}/../ld.so.preload"), mount).is_none());
        assert!(selection_from_uri("file:///etc/ld.so.preload", mount).is_none());
        assert!(selection_from_uri(&format!("http://{mount}/abc/ld.so.preload"), mount).is_none());
        assert!(valid_document_id("aB3_-x"));
        assert!(!valid_document_id(""));
        assert!(!valid_document_id("a/b"));
    }
}
