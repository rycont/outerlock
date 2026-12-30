use serde::Deserialize;
use std::{
    collections::BTreeSet,
    time::{SystemTime, UNIX_EPOCH},
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Deserialize)]
#[serde(rename_all = "UPPERCASE")]
pub(crate) enum Kind {
    #[serde(rename = "Android")]
    Android,
    Cli,
    Dns,
    #[serde(rename = "Network")]
    Network,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Entity {
    id: String,
    kind: Kind,
    groups: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenPolicy {
    as_of: u64,
    full_open_until: Option<u64>,
    targets: Vec<OpenTarget>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OpenTarget {
    id: String,
    kind: Kind,
    groups: Vec<String>,
    expires_at: u64,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DisplayTarget {
    pub(crate) kind: Kind,
    pub(crate) name: String,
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
    pub fn active(
        self,
        phone: bool,
        app_label: impl Fn(&str) -> Option<String>,
    ) -> Option<(u64, u64, Vec<DisplayTarget>)> {
        let until = self
            .full_open_until
            .or_else(|| self.targets.first().map(|x| x.expires_at))?;
        let remaining = until.checked_sub(self.as_of)?;
        if remaining == 0 || remaining > 31_536_000_000 {
            return None;
        }
        if self.full_open_until.is_some() {
            return self
                .targets
                .is_empty()
                .then(|| (until, remaining, Vec::new()));
        }
        if self.targets.len() > 2048 {
            return None;
        }
        let mut seen = BTreeSet::new();
        let mut labels = Vec::with_capacity(self.targets.len());
        for t in self.targets {
            if t.expires_at != until
                || !safe_text(&t.id)
                || t.id.len() > 255
                || (t.kind == Kind::Android && !package_name(&t.id))
                || t.groups.iter().any(|x| !safe_text(x))
                || !seen.insert((t.kind, t.id.clone()))
            {
                return None;
            }
            let name = (t.kind == Kind::Android && phone)
                .then(|| app_label(&t.id))
                .flatten()
                .filter(|label| safe_text(label))
                .unwrap_or(t.id);
            labels.push(DisplayTarget { kind: t.kind, name });
        }
        labels.sort_by_key(|item| !item.kind.applies_to(phone));
        Some((until, remaining, labels))
    }
}

pub struct LockState {
    pub locked: bool,
    pub packages: BTreeSet<String>,
    /// 호스트 정책 스냅샷에 그대로 실리는 CLI 이름들. 서버가 준 순서를 지킨다.
    pub cli: Vec<String>,
    /// `pluck` 그룹의 네트워크 규칙. 이미 최종 결정이므로 앱이 다시 해석하지 않는다.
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
            if !safe_text(&e.id)
                || !e.groups.iter().all(|group| safe_text(group))
                || !seen.insert((e.kind, e.id.clone()))
            {
                return None;
            }
            match e.kind {
                Kind::Android => {
                    if !package_name(&e.id) || packages.len() >= 2048 {
                        return None;
                    }
                    packages.insert(e.id);
                }
                Kind::Cli => {
                    if !cli_name(&e.id) || cli.len() >= 256 {
                        return None;
                    }
                    cli.push(e.id);
                }
                Kind::Network => {
                    if !e.groups.iter().any(|group| group == "pluck") {
                        continue;
                    }
                    // 레거시 import 지시문은 두 리더 모두 해석하지 않는다.
                    if legacy_import(&e.id) {
                        continue;
                    }
                    if !network_rule(&e.id) || rules.len() >= 512 {
                        return None;
                    }
                    rules.push(e.id);
                }
                Kind::Dns => {}
            }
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
    fn open_policy_uses_only_live_authorized_projection() {
        let policy = |input: &str| {
            serde_json::from_str::<OpenPolicy>(input)
                .unwrap()
                .active(false, |_| None)
        };
        assert_eq!(
            policy(r#"{"asOf":12,"fullOpenUntil":34,"targets":[]}"#).unwrap(),
            (34, 22, Vec::new())
        );
        assert_eq!(policy(r#"{"asOf":12,"fullOpenUntil":null,"targets":[{"id":"example.com","kind":"DNS","groups":[],"expiresAt":34}]}"#).unwrap(),(34,22,vec![DisplayTarget { kind: Kind::Dns, name: "example.com".into() }]));
        assert!(policy(r#"{"asOf":12,"fullOpenUntil":null,"targets":[]}"#).is_none());
        assert!(policy(r#"{"asOf":12,"fullOpenUntil":11,"targets":[]}"#).is_none());
        assert!(policy(r#"{"asOf":12,"fullOpenUntil":null,"targets":[{"id":"example.com","kind":"DNS","groups":[],"expiresAt":34},{"id":"sample.com","kind":"DNS","groups":[],"expiresAt":35}]}"#).is_none());
    }
    #[test]
    fn open_targets_resolve_android_names_and_prioritize_the_platform() {
        let body = r#"{"asOf":12,"targets":[
            {"id":"example.com","kind":"DNS","groups":[],"expiresAt":34},
            {"id":"example.org/news","kind":"Network","groups":[],"expiresAt":34},
            {"id":"com.example.reader","kind":"Android","groups":[],"expiresAt":34},
            {"id":"com.example.unknown","kind":"Android","groups":[],"expiresAt":34}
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
    #[test]
    fn malformed_policy_does_not_open() {
        assert!(LockState::decode("{}").is_none());
        assert!(!LockState::decode("[]").unwrap().locked);
        assert!(
            LockState::decode(r#"[{"id":"a.example","kind":"DNS","groups":[]}]"#)
                .unwrap()
                .locked
        );
        assert!(
            LockState::decode(r#"[{"id":"a.b; exit","kind":"Android","groups":[]}]"#).is_none()
        );
        assert!(LockState::decode(r#"[{"id":"a.b","kind":"Android","groups":[]},{"id":"a.b","kind":"Android","groups":[]}]"#).is_none());
    }
    #[test]
    fn locked_state_keeps_the_final_cli_and_network_decisions() {
        const ROWS: [&str; 6] = [
            r#"{"id":"pnpm","kind":"CLI","groups":[]}"#,
            r#"{"id":"block program pnpm","kind":"Network","groups":["pluck"]}"#,
            r#"{"id":"block https://news.example/x program vp","kind":"Network","groups":["pluck"]}"#,
            r#"{"id":"import 6f1c0a1e-1f2b-4c3d-8e9f-0123456789ab","kind":"Network","groups":["pluck"]}"#,
            r#"{"id":"block program vp","kind":"Network","groups":["other"]}"#,
            r#"{"id":"com.example.reader","kind":"Android","groups":[]}"#,
        ];
        let body = format!("[{}]", ROWS.join(","));
        let state = LockState::decode(&body).unwrap_or_else(|| panic!("decode failed: {body}"));
        assert!(state.locked);
        assert_eq!(state.cli, ["pnpm"]);
        assert_eq!(
            state.rules,
            [
                "block program pnpm",
                "block https://news.example/x program vp"
            ]
        );
        assert_eq!(state.packages.len(), 1);
        assert!(LockState::decode(r#"[{"id":"pn pm","kind":"CLI","groups":[]}]"#).is_none());
        assert!(
            LockState::decode(r#"[{"id":"block https://a.example/\n","kind":"Network","groups":["pluck"]}]"#)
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
