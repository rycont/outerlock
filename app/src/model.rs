use serde::Deserialize;
use std::{
    collections::BTreeSet,
    time::{SystemTime, UNIX_EPOCH},
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(crate) enum Kind {
    Android,
    Cli,
    Dns,
    Network,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Entity {
    name: String,
    kind: Kind,
    groups: Vec<String>,
}

/// The rate the server books: one number, the multiple of the seconds a window
/// costs. What a rate means is this client's policy, not the server's.
pub type Rate = f64;
/// The ordinary unlock: one second of the balance per second open.
pub const NORMAL: Rate = 1.0;
/// The emergency unlock in settings, charged double.
pub const EMERGENCY: Rate = 2.0;
pub fn is_emergency(rate: Rate) -> bool {
    rate > NORMAL
}
/// The open window as `GET /unlock` reports it: what is open right now, when it
/// closes, and which catalog entries it covers.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenPolicy {
    locked: bool,
    relock_at: Option<u64>,
    remaining_ms: Option<u64>,
    targets: Vec<OpenTarget>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct OpenTarget {
    name: String,
    kind: Kind,
    groups: Vec<String>,
}
/// One entry the unlock sheet can open on its own: the name the server uses,
/// and what to show for it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CatalogRow {
    pub package: String,
    pub label: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DisplayTarget {
    pub(crate) kind: Kind,
    pub(crate) name: String,
}

impl OpenPolicy {
    /// The Android packages the open window covers, as the server named them.
    pub fn android_targets(&self) -> impl Iterator<Item = &str> {
        self.targets
            .iter()
            .filter(|target| matches!(target.kind, Kind::Android))
            .map(|target| target.name.as_str())
    }
}

impl Kind {
    fn applies_to(self, phone: bool) -> bool {
        match self {
            Self::Android => phone,
            Self::Network | Self::Cli => !phone,
            Self::Dns => false,
        }
    }
}

impl OpenPolicy {
    /// When the open window closes, for a caller that only needs to schedule the
    /// next read. Nothing is decided from it: the app re-reads the state.
    #[cfg(target_os = "android")]
    pub fn relock_at(&self) -> Option<u64> {
        if self.locked {
            return None;
        }
        self.relock_at
    }
    pub fn active(
        self,
        phone: bool,
        app_label: impl Fn(&str) -> Option<String>,
    ) -> Option<(u64, u64, Vec<DisplayTarget>)> {
        if self.locked {
            return None;
        }
        let until = self.relock_at?;
        let remaining = self.remaining_ms?;
        if remaining == 0 || remaining > 31_536_000_000 {
            return None;
        }
        if self.targets.len() > 2048 {
            return None;
        }
        let mut seen = BTreeSet::new();
        let mut labels = Vec::with_capacity(self.targets.len());
        for t in self.targets {
            if !safe_text(&t.name)
                || t.name.len() > 255
                || (t.kind == Kind::Android && !package_name(&t.name))
                || t.groups.iter().any(|x| !safe_text(x))
                || !seen.insert((t.kind, t.name.clone()))
            {
                return None;
            }
            let name = (t.kind == Kind::Android && phone)
                .then(|| app_label(&t.name))
                .flatten()
                .filter(|label| safe_text(label))
                .unwrap_or(t.name);
            labels.push(DisplayTarget { kind: t.kind, name });
        }
        labels.sort_by_key(|item| !item.kind.applies_to(phone));
        Some((until, remaining, labels))
    }
}

/// 서버가 들고 있는 식단·음주 기록 하나. 앱은 이걸 읽어 그대로 셸에 넘기고,
/// Health Connect는 `id`로 중복을 걸러낸다.
#[derive(Clone, Debug, PartialEq, serde::Deserialize, serde::Serialize)]
// 폰에서만 쓰지만, 서버 응답 모양은 데스크톱 테스트에서 검증한다.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
pub struct HealthRecord {
    pub id: String,
    /// `nutrition` 또는 `alcohol`.
    pub kind: String,
    /// 시작 시각(epoch ms).
    pub at: i64,
    /// 끝 시각. 식단은 구간이라 있고 음주는 없다.
    pub until: Option<i64>,
    pub label: String,
    /// 식단만: breakfast | lunch | dinner | snack.
    pub meal: Option<String>,
    pub kcal: Option<f64>,
    #[serde(rename = "sugarGrams")]
    pub sugar_grams: Option<f64>,
    /// 음주만: 어떤 술인지. Health Connect가 음료 종류를 요구한다.
    pub beverage: Option<String>,
    #[serde(rename = "alcoholGrams")]
    pub alcohol_grams: Option<f64>,
    pub drinks: Option<f64>,
    pub note: Option<String>,
}

pub struct LockState {
    pub locked: bool,
    pub packages: BTreeSet<String>,
    /// 호스트 정책 스냅샷에 그대로 실리는 CLI 이름들. 서버가 준 순서를 지킨다.
    pub cli: Vec<String>,
    /// 네트워크 규칙. 이미 최종 결정이므로 앱이 다시 해석하지 않는다.
    pub rules: Vec<String>,
}
impl LockState {
    pub fn decode(json: &str) -> Option<Self> {
        let rows: Vec<Entity> = serde_json::from_str(json).ok()?;
        let mut seen = BTreeSet::new();
        let mut packages = BTreeSet::new();
        let mut cli = Vec::new();
        let mut rules = Vec::new();
        for e in rows {
            // One entry the device cannot enforce must not throw away the whole
            // catalog: a display label in the android list used to fail the parse
            // and leave the phone with no lock state at all.
            if !safe_text(&e.name) || !e.groups.iter().all(|group| safe_text(group)) {
                return None;
            }
            let key = (e.kind, e.name.clone());
            if seen.contains(&key) {
                continue;
            }
            match e.kind {
                Kind::Android => {
                    if !package_name(&e.name) {
                        continue;
                    }
                    if packages.len() >= 2048 {
                        return None;
                    }
                    packages.insert(e.name);
                }
                Kind::Cli => {
                    if !cli_name(&e.name) {
                        continue;
                    }
                    if cli.len() >= 256 {
                        return None;
                    }
                    cli.push(e.name);
                }
                Kind::Network => {
                    // 레거시 import 지시문은 두 리더 모두 해석하지 않는다.
                    if legacy_import(&e.name) {
                        continue;
                    }
                    if !network_rule(&e.name) {
                        continue;
                    }
                    if rules.len() >= 512 {
                        return None;
                    }
                    rules.push(e.name);
                }
                Kind::Dns => {}
            }
            // Only an entry the device can actually enforce counts as locked.
            seen.insert(key);
        }
        Some(Self {
            locked: !seen.is_empty(),
            packages,
            cli,
            rules,
        })
    }
}
fn cli_name(text: &str) -> bool {
    let mut bytes = text.bytes();
    matches!(bytes.next(), Some(c) if c.is_ascii_alphanumeric() || c == b'_' || c == b'+')
        && text.len() <= 63
        && bytes.all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'+' | b'.' | b'-'))
}
fn program_name(text: &str) -> bool {
    !text.is_empty()
        && text.len() <= 63
        && text
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'+' | b'.' | b'-'))
}
fn network_rule(text: &str) -> bool {
    let Some(rest) = text.strip_prefix("block ") else {
        return false;
    };
    if let Some(name) = rest.strip_prefix("program ") {
        return program_name(name);
    }
    let (target, program) = match rest.split_once(" program ") {
        Some((target, program)) => (target, Some(program)),
        None => (rest, None),
    };
    !target.is_empty()
        && target.len() <= 2048
        && target.bytes().all(|c| {
            c.is_ascii_alphanumeric() || b"._~:/%+?&=,@!#-".contains(&c)
        })
        && program.is_none_or(program_name)
}
fn legacy_import(text: &str) -> bool {
    let Some(id) = text.strip_prefix("import ") else {
        return false;
    };
    // 8-4-4-4-12 16진수 UUID. 두 리더 모두 이 지시문을 해석하지 않으므로 싣지 않는다.
    id.len() == 36
        && id.bytes().enumerate().all(|(index, byte)| {
            if matches!(index, 8 | 13 | 18 | 23) {
                byte == b'-'
            } else {
                byte.is_ascii_hexdigit()
            }
        })
}
fn safe_text(text: &str) -> bool {
    !text.trim().is_empty() && !text.chars().any(char::is_control)
}
pub fn package_name(text: &str) -> bool {
    text.len() <= 255
        && text.contains('.')
        && text.split('.').all(|part| {
            let mut bytes = part.bytes();
            matches!(bytes.next(), Some(c) if c.is_ascii_alphabetic())
                && bytes.all(|c| c.is_ascii_alphanumeric() || c == b'_')
        })
}

pub fn duration_minutes(text: &str) -> Option<u32> {
    let text = text.trim();
    if text.is_empty() || !text.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let minutes = text.parse().ok()?;
    (1..=525_600).contains(&minutes).then_some(minutes)
}

pub fn balance_text(seconds: i64) -> String {
    let seconds_abs = seconds.unsigned_abs();
    format!(
        "{}{}:{:02}:{:02}",
        if seconds < 0 { "−" } else { "" },
        seconds_abs / 3600,
        seconds_abs % 3600 / 60,
        seconds_abs % 60
    )
}

pub fn open_time_text<Tz: chrono::TimeZone>(
    as_of: chrono::DateTime<Tz>,
    until: chrono::DateTime<Tz>,
) -> String {
    use chrono::Timelike;
    let days = (until.date_naive() - as_of.date_naive()).num_days();
    let hour = until.hour();
    let minute = until.minute();
    match days {
        0 if as_of.hour() == hour => format!("{minute}분"),
        0 => format!("{hour}시 {minute}분"),
        1 => format!("내일 {hour}시 {minute}분"),
        _ => format!("{days}일 뒤 {hour}시 {minute}분"),
    }
}

pub fn now_ms() -> Option<u64> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()?
        .as_millis()
        .try_into()
        .ok()
}


#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_rate_above_one_is_the_emergency_one() {
        assert!(!is_emergency(NORMAL));
        assert!(is_emergency(EMERGENCY));
        assert!(is_emergency(1.5));
        assert!(!is_emergency(1.0));
        assert!(is_emergency(2.0));
        assert!(!is_emergency(0.0));
        assert!(is_emergency(3.0));
    }
    #[test]
    fn open_policy_uses_only_live_authorized_projection() {
        let policy = |input: &str| {
            serde_json::from_str::<OpenPolicy>(input)
                .unwrap()
                .active(false, |_| None)
        };
        assert_eq!(
            policy(r#"{"locked":false,"relockAt":34,"remainingMs":22,"targets":[]}"#).unwrap(),
            (34, 22, Vec::new())
        );
        assert_eq!(
            policy(r#"{"locked":false,"relockAt":34,"remainingMs":22,"targets":[{"name":"example.com","kind":"dns","groups":[]}]}"#).unwrap(),
            (34, 22, vec![DisplayTarget { kind: Kind::Dns, name: "example.com".into() }])
        );
        assert!(policy(r#"{"locked":true,"relockAt":null,"remainingMs":null,"targets":[]}"#).is_none());
        assert!(policy(r#"{"locked":false,"relockAt":34,"remainingMs":0,"targets":[]}"#).is_none());
        assert!(policy(r#"{"locked":false,"relockAt":null,"remainingMs":22,"targets":[]}"#).is_none());
        assert!(policy(r#"{"locked":false,"relockAt":34,"remainingMs":22,"targets":[{"name":"example.com","kind":"dns","groups":[]},{"name":"example.com","kind":"dns","groups":[]}]}"#).is_none());
    }
    #[test]
    fn open_targets_resolve_android_names_and_prioritize_the_platform() {
        let body = r#"{"locked":false,"relockAt":34,"remainingMs":22,"targets":[
            {"name":"example.com","kind":"dns","groups":[]},
            {"name":"example.org/news","kind":"network","groups":[]},
            {"name":"com.example.reader","kind":"android","groups":[]},
            {"name":"com.example.unknown","kind":"android","groups":[]}
        ]}"#;
        let decode = || serde_json::from_str::<OpenPolicy>(body).unwrap();
        let (_, _, rows) = decode()
            .active(true, |p| (p == "com.example.reader").then(|| "리더".into()))
            .unwrap();
        assert_eq!(
            rows.iter().map(|r| r.name.as_str()).collect::<Vec<_>>(),
            [
                "리더",
                "com.example.unknown",
                "example.com",
                "example.org/news"
            ]
        );
        let (_, _, rows) = decode()
            .active(false, |_| panic!("no phone label lookup on desktop"))
            .unwrap();
        assert_eq!(
            rows.iter().map(|r| r.name.as_str()).collect::<Vec<_>>(),
            [
                "example.org/news",
                "example.com",
                "com.example.reader",
                "com.example.unknown"
            ]
        );
    }
    #[test]
    fn deadline_label_uses_only_needed_clock_parts() {
        use chrono::{TimeZone, Utc};
        let at = |day, hour, min| Utc.with_ymd_and_hms(2026, 12, day, hour, min, 0).unwrap();
        assert_eq!(open_time_text(at(26, 13, 3), at(26, 13, 23)), "23분");
        assert_eq!(open_time_text(at(26, 12, 58), at(26, 13, 32)), "13시 32분");
        assert_eq!(open_time_text(at(26, 23, 58), at(27, 0, 4)), "내일 0시 4분");
    }
    #[test]
    fn malformed_policy_does_not_open() {
        assert!(LockState::decode("{}").is_none());
        assert!(!LockState::decode("[]").unwrap().locked);
        assert!(
            LockState::decode(r#"[{"name":"a.example","kind":"dns","groups":[]}]"#)
                .unwrap()
                .locked
        );
        // An android entry that is not a package name cannot be enforced, so it
        // is skipped: one bad row must not cost the device its whole catalog.
        assert!(
            !LockState::decode(r#"[{"name":"a.b; exit","kind":"android","groups":[]}]"#)
                .unwrap()
                .locked
        );
        assert!(
            LockState::decode(r#"[{"name":"com.example.reader","kind":"android","groups":[]}]"#)
                .unwrap()
                .packages
                .contains("com.example.reader")
        );
        // A repeated row is the same target twice, not a reason to drop the rest.
        let repeated = LockState::decode(
            r#"[{"name":"a.b","kind":"android","groups":[]},{"name":"a.b","kind":"android","groups":[]}]"#,
        )
        .unwrap();
        assert_eq!(repeated.packages.len(), 1);
    }
    #[test]
    fn locked_state_keeps_the_final_cli_and_network_decisions() {
        const ROWS: [&str; 6] = [
            r#"{"name":"pnpm","kind":"cli","groups":[]}"#,
            r#"{"name":"block program pnpm","kind":"network","groups":[]}"#,
            // A group on the entry changes nothing: the kind is what decides.
            r#"{"name":"block https://news.example/x program vp","kind":"network","groups":["pluck"]}"#,
            r#"{"name":"import 6f1c0a1e-1f2b-4c3d-8e9f-0123456789ab","kind":"network","groups":[]}"#,
            r#"{"name":"block program vp","kind":"network","groups":[]}"#,
            r#"{"name":"com.example.reader","kind":"android","groups":[]}"#,
        ];
        let body = format!("[{}]", ROWS.join(","));
        let state = LockState::decode(&body).unwrap_or_else(|| panic!("decode failed: {body}"));
        assert!(state.locked);
        assert_eq!(state.cli, ["pnpm"]);
        assert_eq!(
            state.rules,
            [
                "block program pnpm",
                "block https://news.example/x program vp",
                "block program vp"
            ]
        );
        assert_eq!(state.packages.len(), 1);
        assert!(LockState::decode(r#"[{"id":"pn pm","kind":"CLI","groups":[]}]"#).is_none());
        assert!(
            LockState::decode(r#"[{"id":"block https://a.example/\n","kind":"Network","groups":[]}]"#)
                .is_none()
        );
    }
    #[test]
    fn minute_and_balance_format() {
        assert_eq!(duration_minutes("3"), Some(3));
        assert_eq!(duration_minutes("0"), None);
        assert_eq!(duration_minutes("+1"), None);
        assert_eq!(duration_minutes("525601"), None);
        assert_eq!(balance_text(-3661), "−1:01:01");
    }
}

#[cfg(test)]
mod health_tests {
    use super::HealthRecord;

    #[test]
    fn a_server_record_decodes_with_its_health_connect_fields() {
        let raw = r#"[
            {"id":"meal-1","kind":"nutrition","at":1700000000000,
             "until":1700001800000,"label":"김치찌개","meal":"lunch",
             "kcal":600,"sugarGrams":8.5,"alcoholGrams":null,
             "drinks":null,"note":null},
            {"id":"drink-1","kind":"alcohol","at":1700003600000,
             "until":null,"label":"소주 두 잔","meal":null,
             "kcal":null,"sugarGrams":null,"beverage":"soju","alcoholGrams":16,
             "drinks":2,"note":"회식"}
        ]"#;
        let records: Vec<HealthRecord> = serde_json::from_str(raw).unwrap();
        assert_eq!(records[0].meal.as_deref(), Some("lunch"));
        assert_eq!(records[0].sugar_grams, Some(8.5));
        assert_eq!(records[0].until, Some(1700001800000));
        assert_eq!(records[1].alcohol_grams, Some(16.0));
        assert_eq!(records[1].beverage.as_deref(), Some("soju"));
        assert_eq!(records[1].drinks, Some(2.0));
        assert_eq!(records[1].until, None);
        // 셸로 넘길 때도 같은 이름으로 나가야 한다.
        let json = serde_json::to_string(&records[1]).unwrap();
        assert!(json.contains("\"alcoholGrams\":16"), "{json}");
        assert!(json.contains("\"sugarGrams\":null"), "{json}");
    }
}
