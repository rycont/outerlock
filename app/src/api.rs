use crate::model::{LockState, now_ms};
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::time::{Duration, Instant};
use zeroize::Zeroizing;

pub const ORIGIN: &str = "https://outerlock.rycont.workers.dev";

#[derive(Debug, Clone, Copy)]
pub enum Error {
    Network,
    Malformed,
    Http(u16),
    Credentials,
    Store,
}

pub struct Api(ureq::Agent, String);
#[derive(Deserialize)]
pub struct LoginOptions {
    pub flow_id: String,
    pub public_key: Value,
    pub expires_at: u64,
}
const SESSION_TTL_SECONDS: u64 = 2_592_000;
const FLOW_COOKIE: &str = "__Host-outerlock-passkey-flow";
const SESSION_COOKIE: &str = "__Host-outerlock-session";
const CHALLENGE_TTL_MS: u64 = 110_000;
struct ZeroizingString(Zeroizing<String>);
impl<'de> Deserialize<'de> for ZeroizingString {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        Ok(Self(Zeroizing::new(String::deserialize(d)?)))
    }
}
pub struct AccessToken {
    raw: Zeroizing<String>,
    expires: Instant,
    expires_at: u64,
}
impl AccessToken {
    pub fn fresh(&self) -> bool {
        self.expires > Instant::now() && now_ms().is_some_and(|now| now < self.expires_at)
    }
    pub fn restore(raw: &str) -> Result<Self, Error> {
        let saved: StoredSession = serde_json::from_str(raw).map_err(|_| Error::Credentials)?;
        Self::from_session(saved, now_ms().ok_or(Error::Store)?)
    }
    fn from_session(saved: StoredSession, now: u64) -> Result<Self, Error> {
        let remaining = saved
            .expires_at
            .checked_sub(now)
            .ok_or(Error::Credentials)?;
        if remaining == 0
            || remaining > SESSION_TTL_SECONDS * 1000
            || !valid_access(&saved.access_token.0)
        {
            return Err(Error::Credentials);
        }
        Ok(Self {
            raw: saved.access_token.0,
            expires: Instant::now() + Duration::from_millis(remaining),
            expires_at: saved.expires_at,
        })
    }
    pub fn serialize(&self) -> Result<Zeroizing<String>, Error> {
        #[derive(serde::Serialize)]
        struct Session<'a> {
            access_token: &'a str,
            expires_at: u64,
        }
        serde_json::to_string(&Session {
            access_token: self.raw.as_str(),
            expires_at: self.expires_at,
        })
        .map(Zeroizing::new)
        .map_err(|_| Error::Store)
    }
}
#[derive(Deserialize)]
struct StoredSession {
    access_token: ZeroizingString,
    expires_at: u64,
}
/// GET /unlock 한 번의 답. 열린 창은 `open`이 그대로 들고 있다.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnlockView {
    pub rate: crate::model::Rate,
    #[serde(flatten)]
    pub open: crate::model::OpenPolicy,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UnlockReply {
    #[serde(rename = "relockAt")]
    pub relock_at: Option<u64>,
}
#[derive(Deserialize)]
struct Bank {
    #[serde(rename = "balanceSeconds")]
    balance_seconds: i64,
}

impl Api {
    pub fn new() -> Self {
        Self::with_timeout(Duration::from_secs(6))
    }
    pub fn with_timeout(timeout: Duration) -> Self {
        let config = ureq::Agent::config_builder()
            .max_redirects(0)
            .timeout_global(Some(timeout))
            .http_status_as_error(false)
            .build();
        Self(config.into(), ORIGIN.to_owned())
    }
    /// A client for a test server instead of the production origin.
    #[cfg(test)]
    pub fn at(base: impl Into<String>) -> Self {
        let mut api = Self::with_timeout(Duration::from_secs(2));
        api.1 = base.into();
        api
    }
    fn http(
        &self,
        path: &str,
        bearer: Option<&AccessToken>,
        data: Option<Value>,
    ) -> Result<(u16, String), Error> {
        self.http_scoped(path, bearer, data, None)
    }
    fn http_scoped(
        &self,
        path: &str,
        bearer: Option<&AccessToken>,
        data: Option<Value>,
        installation: Option<&str>,
    ) -> Result<(u16, String), Error> {
        if installation.is_some_and(|id| !opaque_id(id)) {
            return Err(Error::Credentials);
        }
        let url = format!("{}{path}", self.1);
        let header = bearer.map(|token| Zeroizing::new(format!("Bearer {}", token.raw.as_str())));
        let mut r = if let Some(data) = data {
            let mut builder = self
                .0
                .post(&url)
                .header("accept", "application/json")
                .header("cache-control", "no-cache");
            if let Some(h) = &header {
                builder = builder.header("authorization", h.as_str());
            }
            if let Some(id) = installation {
                builder = builder.header("X-Outerlock-Installation", id);
            }
            builder.send_json(data)
        } else {
            let mut builder = self
                .0
                .get(&url)
                .header("accept", "application/json")
                .header("cache-control", "no-cache");
            if let Some(h) = &header {
                builder = builder.header("authorization", h.as_str());
            }
            if let Some(id) = installation {
                builder = builder.header("X-Outerlock-Installation", id);
            }
            builder.call()
        }
        .map_err(|_| Error::Network)?;
        let status = r.status().as_u16();
        let raw = r
            .body_mut()
            .with_config()
            .limit(262_144)
            .read_to_string()
            .map_err(|_| Error::Malformed)?;
        Ok((status, raw))
    }
    fn decode<T: DeserializeOwned>((status, raw): (u16, String)) -> Result<T, Error> {
        if !(200..=299).contains(&status) {
            return Err(Error::Http(status));
        }
        serde_json::from_str(&raw).map_err(|_| Error::Malformed)
    }
    fn get<T: DeserializeOwned>(&self, path: &str, token: &AccessToken) -> Result<T, Error> {
        Self::decode(self.http(path, Some(token), None)?)
    }
    fn post<T: DeserializeOwned>(
        &self,
        path: &str,
        token: &AccessToken,
        data: Value,
    ) -> Result<T, Error> {
        Self::decode(self.http(path, Some(token), Some(data))?)
    }
    /// What the device must enforce. The device reads it with its own secret, so
    /// this works with no session at all; an owner session is accepted too.
    #[cfg(target_os = "android")]
    /// 서버가 들고 있는 최근 30일 식단·음주 기록. 기기 시크릿이나 세션 토큰
    /// 어느 쪽으로도 읽는다. 중복은 Health Connect가 id로 걸러내므로 앱은
    /// 커서를 저장하지 않고 매번 같은 구간을 읽는다.
    pub fn health_records(
        &self,
        bearer: Option<&AccessToken>,
        device_secret: Option<&str>,
    ) -> Result<Vec<crate::model::HealthRecord>, Error> {
        let url = format!("{}/health-record", self.1);
        let header = bearer.map(|token| Zeroizing::new(format!("Bearer {}", token.raw.as_str())));
        let mut builder = self
            .0
            .get(&url)
            .header("accept", "application/json")
            .header("cache-control", "no-cache");
        if let Some(h) = &header {
            builder = builder.header("authorization", h.as_str());
        }
        if let Some(secret) = device_secret {
            builder = builder.header("x-outerlock-device", secret);
        }
        let mut response = builder.call().map_err(|_| Error::Network)?;
        let status = response.status().as_u16();
        let raw = response
            .body_mut()
            .with_config()
            .limit(262_144)
            .read_to_string()
            .map_err(|_| Error::Malformed)?;
        if status != 200 {
            return Err(Error::Http(status));
        }
        serde_json::from_str(&raw).map_err(|_| Error::Malformed)
    }

    pub fn lock_state(
        &self,
        bearer: Option<&AccessToken>,
        device_secret: Option<&str>,
    ) -> Result<LockState, Error> {
        if device_secret.is_some_and(|secret| !opaque_id(secret)) {
            return Err(Error::Credentials);
        }
        let url = format!("{}/locked", self.1);
        let header = bearer.map(|token| Zeroizing::new(format!("Bearer {}", token.raw.as_str())));
        let mut builder = self
            .0
            .get(&url)
            .header("accept", "application/json")
            .header("cache-control", "no-cache");
        if let Some(h) = &header {
            builder = builder.header("authorization", h.as_str());
        }
        if let Some(secret) = device_secret {
            builder = builder.header("x-outerlock-device", secret);
        }
        let mut response = builder.call().map_err(|_| Error::Network)?;
        let status = response.status().as_u16();
        let raw = response
            .body_mut()
            .with_config()
            .limit(262_144)
            .read_to_string()
            .map_err(|_| Error::Malformed)?;
        if status != 200 {
            return Err(Error::Http(status));
        }
        LockState::decode(&raw).ok_or(Error::Malformed)
    }
    /// When the server relocks, from the one view that carries it. Only ever a
    /// scheduling hint for the next read.
    #[cfg(target_os = "android")]
    pub fn lock_deadline(&self, token: &AccessToken) -> Result<Option<u64>, Error> {
        let view: UnlockView = self.get("/unlock", token)?;
        Ok(view
            .open
            .relock_at()
            .filter(|ms| *ms > 0 && *ms <= 31_536_000_000))
    }
    /// 잠금이 바뀌면 서버가 밀어 준다. 연결이 끊기면 조용히 돌아와 다시 붙는다.
    #[cfg(not(target_os = "android"))]
    pub fn stream_lock_changes(&self, on_change: impl Fn()) -> Result<(), Error> {
        let mut response = self
            .0
            .get(&format!("{}/locked/changes", self.1))
            .header("accept", "text/event-stream")
            .header("cache-control", "no-cache")
            .call()
            .map_err(|_| Error::Network)?;
        let mut reader = std::io::BufReader::new(response.body_mut().as_reader());
        let mut line = String::new();
        loop {
            line.clear();
            match std::io::BufRead::read_line(&mut reader, &mut line) {
                Ok(0) => return Ok(()),
                Ok(_) => {
                    if line.starts_with("data:") || line.starts_with("event:") {
                        on_change();
                    }
                }
                Err(_) => return Err(Error::Network),
            }
        }
    }

    /// 잠금 화면의 한 번의 읽기: 지금 열려 있는지, 언제 다시 잠기는지, 지금 열면 얼마인지.
    /// The browser extension the server publishes: the address a browser
    /// installs it from, after the bytes behind it match the digest the slot
    /// names. A slot that is missing, or bytes that do not match, are an error
    /// rather than a link the user would click and find broken.
    pub fn extension_install(&self) -> Result<String, Error> {
        let manifest: Value =
            self.plain(&format!("{}/releases/manifest", self.1), 16_384)?;
        let (path, sha256, size) = extension_slot(&manifest).ok_or(Error::Malformed)?;
        let target = format!("{}{}", self.1, path);
        let bytes = self.bytes(&target, 1_048_576)?;
        if bytes.len() as u64 != size {
            return Err(Error::Malformed);
        }
        let digest = Sha256::digest(&bytes);
        let hex: String = digest.iter().map(|b| format!("{b:02x}")).collect();
        if !hex.eq_ignore_ascii_case(&sha256) {
            return Err(Error::Malformed);
        }
        Ok(target)
    }

    /// A JSON read that needs no credential.
    fn plain<T: serde::de::DeserializeOwned>(&self, url: &str, limit: u64) -> Result<T, Error> {
        let mut response = self
            .0
            .get(url)
            .header("accept", "application/json")
            .header("cache-control", "no-cache")
            .call()
            .map_err(|_| Error::Network)?;
        let raw = response
            .body_mut()
            .with_config()
            .limit(limit)
            .read_to_string()
            .map_err(|_| Error::Malformed)?;
        serde_json::from_str(&raw).map_err(|_| Error::Malformed)
    }

    /// Bytes of a published artifact, bounded by what the caller expects.
    fn bytes(&self, url: &str, limit: u64) -> Result<Vec<u8>, Error> {
        let mut response = self
            .0
            .get(url)
            .header("accept", "application/x-xpinstall")
            .call()
            .map_err(|_| Error::Network)?;
        response
            .body_mut()
            .with_config()
            .limit(limit)
            .read_to_vec()
            .map_err(|_| Error::Malformed)
    }

    pub fn unlock_view(&self, token: &AccessToken) -> Result<UnlockView, Error> {
        self.get("/unlock", token)
    }
    /// Every entry the server manages. A device reads this with its own secret,
    /// so the apply knows what it may have to release even with no session.
    pub fn catalog(&self, device_secret: Option<&str>) -> Result<Vec<String>, Error> {
        #[derive(Deserialize)]
        struct Entry {
            name: String,
            kind: String,
        }
        if device_secret.is_some_and(|secret| !opaque_id(secret)) {
            return Err(Error::Credentials);
        }
        let url = format!("{}/catalog", self.1);
        let mut builder = self
            .0
            .get(&url)
            .header("accept", "application/json")
            .header("cache-control", "no-cache");
        if let Some(secret) = device_secret {
            builder = builder.header("x-outerlock-device", secret);
        }
        let mut response = builder.call().map_err(|_| Error::Network)?;
        let status = response.status().as_u16();
        let raw = response
            .body_mut()
            .with_config()
            .limit(262_144)
            .read_to_string()
            .map_err(|_| Error::Malformed)?;
        if status != 200 {
            return Err(Error::Http(status));
        }
        let entries: Vec<Entry> = serde_json::from_str(&raw).map_err(|_| Error::Malformed)?;
        // Only packages can be suspended; dns and cli entries are not device apps.
        Ok(entries
            .into_iter()
            .filter(|entry| entry.kind == "android")
            .map(|entry| entry.name)
            .collect())
    }
    /// 서버 카탈로그의 CLI 이름들. 재잠금 정리에서 "어떤 프로세스를 볼지"를 정하는
    /// 목록이고, 잠금 여부와 무관하게 필요하다.
    pub fn cli_catalog(&self, token: &AccessToken) -> Result<Vec<String>, Error> {
        #[derive(Deserialize)]
        struct Entry {
            name: String,
            kind: String,
        }
        let header = Zeroizing::new(format!("Bearer {}", token.raw.as_str()));
        let url = format!("{}/catalog", self.1);
        let mut response = self
            .0
            .get(&url)
            .header("accept", "application/json")
            .header("cache-control", "no-cache")
            .header("authorization", header.as_str())
            .call()
            .map_err(|_| Error::Network)?;
        let status = response.status().as_u16();
        let raw = response
            .body_mut()
            .with_config()
            .limit(262_144)
            .read_to_string()
            .map_err(|_| Error::Malformed)?;
        if status != 200 {
            return Err(Error::Http(status));
        }
        let entries: Vec<Entry> = serde_json::from_str(&raw).map_err(|_| Error::Malformed)?;
        Ok(entries
            .into_iter()
            .filter(|entry| entry.kind == "cli")
            .map(|entry| entry.name)
            .collect())
    }
    /// 이 기기를 푸시 대상으로 등록한다. 서버는 같은 토큰을 한 행으로 합친다.
    ///
    /// 아직 호출자가 없다: FCM 토큰을 받아 오는 경로가 다음 커밋에서 붙는다.
    #[allow(dead_code)]
    pub fn register_device(
        &self,
        token: &AccessToken,
        fcm_token: &str,
    ) -> Result<(String, String), Error> {
        self.register_device_at(&format!("{}/device", self.1), token, fcm_token)
    }
    fn register_device_at(
        &self,
        url: &str,
        token: &AccessToken,
        fcm_token: &str,
    ) -> Result<(String, String), Error> {
        #[derive(Deserialize)]
        struct Reply {
            id: String,
            #[serde(default)]
            secret: String,
        }
        if !(16..=4096).contains(&fcm_token.len()) {
            return Err(Error::Malformed);
        }
        let platform = if cfg!(target_os = "android") {
            "android"
        } else {
            "linux"
        };
        let header = Zeroizing::new(format!("Bearer {}", token.raw.as_str()));
        let mut response = self
            .0
            .post(url)
            .header("accept", "application/json")
            .header("authorization", header.as_str())
            .header("cache-control", "no-cache")
            .send_json(json!({"platform": platform, "fcmToken": fcm_token}))
            .map_err(|_| Error::Network)?;
        let status = response.status().as_u16();
        let raw = response
            .body_mut()
            .with_config()
            .limit(4096)
            .read_to_string()
            .map_err(|_| Error::Network)?;
        if status != 200 {
            return Err(Error::Http(status));
        }
        serde_json::from_str::<Reply>(&raw)
            .map(|reply| (reply.id, reply.secret))
            .map_err(|_| Error::Malformed)
    }
    /// 기능 상태는 이름 하나로 읽는다. 지금은 social-mode 하나다.
    pub fn feature_state(&self, token: &AccessToken, name: &str) -> Result<bool, Error> {
        #[derive(Deserialize)]
        struct Feature {
            name: String,
            enabled: bool,
        }
        #[derive(Deserialize)]
        struct State {
            features: Vec<Feature>,
        }
        // 서버는 스위치 전부를 한 번에 준다. 이름으로 골라 읽는다.
        self.get::<State>("/feature-state", token)?
            .features
            .into_iter()
            .find(|feature| feature.name == name)
            .map(|feature| feature.enabled)
            .ok_or(Error::Malformed)
    }
    /// 메서드가 상태 변경이다: DELETE는 기능을 끈다.
    pub fn feature_off(&self, token: &AccessToken, name: &str) -> Result<(), Error> {
        // 이름은 경로가 아니라 질의로 간다: DELETE /feature-state?name=
        let url = format!("{}/feature-state?name={name}", self.1);
        let header = Zeroizing::new(format!("Bearer {}", token.raw.as_str()));
        let response = self
            .0
            .delete(&url)
            .header("accept", "application/json")
            .header("authorization", header.as_str())
            .header("cache-control", "no-cache")
            .call()
            .map_err(|_| Error::Network)?;
        let status = response.status().as_u16();
        if !(200..=299).contains(&status) {
            return Err(Error::Http(status));
        }
        Ok(())
    }
    /// 지금 잠그기: 미래가 아닌 종료 시각을 보내면 서버가 세션을 닫는다. 요금은 쓰이지 않는다.
    pub fn lock_now(&self, token: &AccessToken) -> Result<bool, Error> {
        self.lock_now_at(&format!("{}/unlock", self.1), token)
    }
    fn lock_now_at(&self, url: &str, token: &AccessToken) -> Result<bool, Error> {
        #[derive(Deserialize)]
        struct Reply {
            locked: bool,
        }
        // 서버 시계가 조금 앞서도 "미래 아님"이 되도록 1초 과거로 보낸다.
        let until = now_ms().ok_or(Error::Store)?.saturating_sub(1_000);
        let header = Zeroizing::new(format!("Bearer {}", token.raw.as_str()));
        let mut response = self
            .0
            .post(url)
            .header("accept", "application/json")
            .header("authorization", header.as_str())
            .header("cache-control", "no-cache")
            // Closing states no price: the server books only the seconds the
            // window was actually open.
            .send_json(json!({ "until": until }))
            .map_err(|_| Error::Network)?;
        let status = response.status().as_u16();
        let raw = response
            .body_mut()
            .with_config()
            .limit(4096)
            .read_to_string()
            .map_err(|_| Error::Malformed)?;
        let reply: Reply = Self::decode((status, raw))?;
        if !reply.locked {
            return Err(Error::Malformed);
        }
        Ok(true)
    }
    fn post_public(
        &self,
        path: &str,
        cookie: Option<&str>,
        data: Value,
    ) -> Result<(u16, String, Vec<String>), Error> {
        let url = format!("{}{path}", self.1);
        let mut builder = self
            .0
            .post(&url)
            .header("accept", "application/json")
            .header("cache-control", "no-cache")
            .header("origin", ORIGIN);
        if let Some(cookie) = cookie {
            builder = builder.header("cookie", cookie);
        }
        let mut r = builder.send_json(data).map_err(|_| Error::Network)?;
        let status = r.status().as_u16();
        let cookies = r
            .headers()
            .get_all("set-cookie")
            .iter()
            .filter_map(|value| value.to_str().ok())
            .map(str::to_owned)
            .collect();
        let raw = r
            .body_mut()
            .with_config()
            .limit(262_144)
            .read_to_string()
            .map_err(|_| Error::Malformed)?;
        Ok((status, raw, cookies))
    }
    pub fn login_options(&self) -> Result<LoginOptions, Error> {
        let started = now_ms().ok_or(Error::Store)?;
        let (status, raw, cookies) =
            self.post_public("/auth/passkeys/login/options", None, json!({}))?;
        if !(200..=299).contains(&status) {
            return Err(Error::Http(status));
        }
        let public_key: Value = serde_json::from_str(&raw).map_err(|_| Error::Malformed)?;
        if !public_key.is_object() {
            return Err(Error::Malformed);
        }
        let flow_id = cookies
            .iter()
            .find_map(|cookie| cookie_value(cookie, FLOW_COOKIE))
            .ok_or(Error::Credentials)?;
        Ok(LoginOptions {
            flow_id,
            public_key,
            expires_at: started + CHALLENGE_TTL_MS,
        })
    }
    pub fn verify_login(&self, flow_id: &str, assertion: Value) -> Result<AccessToken, Error> {
        let started = now_ms().ok_or(Error::Store)?;
        let cookie = format!("{FLOW_COOKIE}={flow_id}");
        let (status, _, cookies) =
            self.post_public("/auth/passkeys/login/verify", Some(&cookie), assertion)?;
        if !(200..=299).contains(&status) {
            return Err(Error::Http(status));
        }
        let session = cookies
            .iter()
            .find_map(|cookie| cookie_value(cookie, SESSION_COOKIE))
            .ok_or(Error::Credentials)?;
        let saved = StoredSession {
            access_token: ZeroizingString(Zeroizing::new(session)),
            expires_at: started + SESSION_TTL_SECONDS * 1000,
        };
        AccessToken::from_session(saved, now_ms().ok_or(Error::Store)?)
    }
    pub fn balance(&self, token: &AccessToken) -> Result<i64, Error> {
        Ok(self.get::<Bank>("/balance", token)?.balance_seconds)
    }
    pub fn unlock(
        &self,
        token: &AccessToken,
        minutes: u32,
        rate: crate::model::Rate,
        targets: &[String],
    ) -> Result<UnlockReply, Error> {
        let (until, body) = unlock_until(minutes, rate, targets)?;
        let reply: UnlockReply = self.post("/unlock", token, body)?;
        if reply.relock_at != Some(until) {
            return Err(Error::Malformed);
        }
        Ok(reply)
    }
}

fn unlock_until(
    minutes: u32,
    rate: crate::model::Rate,
    targets: &[String],
) -> Result<(u64, Value), Error> {
    if !(1..=525_600).contains(&minutes) || !rate.is_finite() || rate < 0.0 {
        return Err(Error::Malformed);
    }
    let until = now_ms()
        .and_then(|now| now.checked_add(u64::from(minutes) * 60_000))
        .ok_or(Error::Malformed)?;
    // An empty list means the whole catalog: the server opens everything.
    let body = if targets.is_empty() {
        json!({"until": until, "rate": rate})
    } else {
        json!({
            "until": until,
            "rate": rate,
            "targets": targets,
        })
    };
    Ok((until, body))
}
fn cookie_value(header: &str, name: &str) -> Option<String> {
    let value = header.split(';').next()?.trim();
    let value = value.strip_prefix(&format!("{name}="))?;
    (!value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_')))
    .then(|| value.to_owned())
}
/// Installation ids travel in a header, so they stay inside this alphabet.
fn opaque_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 128
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn valid_access(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 2048
        && value.bytes().all(|b| {
            b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~' | b'+' | b'/' | b'=')
        })
}

#[cfg(test)]
mod lock_tests {
    use super::*;
    use std::{
        io::{BufRead, BufReader, Write},
        net::TcpListener,
    };

    fn token() -> AccessToken {
        AccessToken {
            raw: Zeroizing::new("test-owner".into()),
            expires: Instant::now() + Duration::from_secs(60),
            expires_at: now_ms().unwrap() + 60_000,
        }
    }

    /// 요청 줄, 헤더, 본문.
    type Captured = (String, std::collections::BTreeMap<String, String>, String);
    /// One request on a throwaway listener; returns the base url and the capture.
    fn once(
        status: &'static str,
        body: &'static str,
    ) -> (String, std::sync::mpsc::Receiver<Captured>) {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(2)))
                .unwrap();
            let mut reader = BufReader::new(&mut stream);
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            let mut headers = std::collections::BTreeMap::new();
            loop {
                let mut header = String::new();
                assert_ne!(reader.read_line(&mut header).unwrap(), 0);
                if header == "\r\n" {
                    break;
                }
                let (key, value) = header.split_once(':').unwrap();
                headers.insert(key.to_ascii_lowercase(), value.trim().to_owned());
            }
            let length = headers
                .get("content-length")
                .and_then(|value| value.parse().ok())
                .unwrap_or(0);
            let mut sent = vec![0u8; length];
            std::io::Read::read_exact(&mut reader, &mut sent).unwrap();
            write!(
                stream,
                "HTTP/1.1 {status}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            )
            .unwrap();
            let _ = tx.send((
                line.trim_end().to_owned(),
                headers,
                String::from_utf8(sent).unwrap(),
            ));
        });
        (url, rx)
    }

    #[test]
    fn lock_now_posts_an_end_time_that_is_not_in_the_future() {
        let (url, requests) = once("200 OK", r#"{"locked":true,"relockAt":null}"#);
        let api = Api::with_timeout(Duration::from_secs(2));
        assert!(api.lock_now_at(&format!("{url}/unlock"), &token()).unwrap());
        let (line, headers, body) = requests.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(line, "POST /unlock HTTP/1.1");
        assert_eq!(
            headers.get("authorization").map(String::as_str),
            Some("Bearer test-owner")
        );
        assert!(!headers.contains_key("if-match"));
        let sent: Value = serde_json::from_str(&body).unwrap();
        assert!(sent.get("rate").is_none());
        let until = sent["until"].as_u64().unwrap();
        assert!(until < now_ms().unwrap());
    }

    #[test]
    fn lock_now_refuses_a_reply_that_is_not_locked() {
        let (url, _requests) = once("200 OK", r#"{"locked":false,"relockAt":null}"#);
        let api = Api::with_timeout(Duration::from_secs(2));
        assert!(matches!(
            api.lock_now_at(&format!("{url}/unlock"), &token()),
            Err(Error::Malformed)
        ));
    }

    #[test]
    fn registering_a_device_posts_the_platform_and_the_token() {
        let (url, requests) = once("200 OK", r#"{"id":"dev_1","secret":"s3cret"}"#);
        let api = Api::with_timeout(Duration::from_secs(2));
        let (id, secret) = api
            .register_device_at(&format!("{url}/device"), &token(), "fcm-token-0123456789")
            .unwrap();
        assert_eq!(id, "dev_1");
        assert_eq!(secret, "s3cret");
        let (line, headers, body) = requests.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(line, "POST /device HTTP/1.1");
        assert_eq!(
            headers.get("authorization").map(String::as_str),
            Some("Bearer test-owner")
        );
        let sent: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(sent["fcmToken"], "fcm-token-0123456789");
        assert!(sent["platform"] == "android" || sent["platform"] == "linux");
    }

    #[test]
    fn registering_a_device_refuses_a_token_the_server_would_reject() {
        let (url, _requests) = once("200 OK", r#"{"id":"dev_1"}"#);
        let api = Api::with_timeout(Duration::from_secs(2));
        assert!(matches!(
            api.register_device_at(&format!("{url}/device"), &token(), "short"),
            Err(Error::Malformed)
        ));
    }

    #[test]
    fn the_unlock_view_reads_the_window_and_the_price() {
        let open = r#"{"locked":false,"relockAt":34,"remainingMs":22,"rate":2.0,"targets":[],"asOf":12}"#;
        let view: UnlockView = serde_json::from_str(open).unwrap();
        assert_eq!(view.rate, crate::model::EMERGENCY);
        assert!(crate::model::is_emergency(view.rate));
        assert_eq!(view.open.active(false, |_| None), Some((34, 22, Vec::new())));
        let closed = r#"{"locked":true,"relockAt":null,"remainingMs":null,"rate":1.0,"targets":[],"asOf":12}"#;
        let view: UnlockView = serde_json::from_str(closed).unwrap();
        assert_eq!(view.open.active(false, |_| None), None);
    }
}
#[cfg(test)]
mod owner_session_tests {
    use super::*;
    #[test]
    fn session_storage_does_not_extend_expiration() {
        let expiry = now_ms().unwrap() + 60_000;
        let raw = json!({"access_token":"test-owner", "expires_at":expiry}).to_string();
        let restored = AccessToken::restore(&raw).unwrap();
        assert!(restored.fresh());
        assert_eq!(restored.expires_at, expiry);
        assert_eq!(
            serde_json::from_str::<Value>(&restored.serialize().unwrap()).unwrap()["expires_at"],
            expiry
        );
        let expired = json!({"access_token":"test-owner", "expires_at":1}).to_string();
        assert!(matches!(
            AccessToken::restore(&expired),
            Err(Error::Credentials)
        ));
    }
}

/// The address, digest and size the manifest's extension slot names, when it
/// names a usable one. A slot that points somewhere else, or that carries a
/// digest this code cannot compare, is not a slot to send anyone to.
pub fn extension_slot(manifest: &Value) -> Option<(String, String, u64)> {
    let slot = manifest.get("zen")?;
    let url = slot.get("url")?.as_str()?;
    let sha256 = slot.get("sha256")?.as_str()?;
    let size = slot.get("size")?.as_u64()?;
    if !url.starts_with("/releases/zen/") || url.contains("..") {
        return None;
    }
    if sha256.len() != 64 || !sha256.chars().all(|c| c.is_ascii_hexdigit()) {
        return None;
    }
    if size == 0 || size > 1_048_576 {
        return None;
    }
    Some((url.to_owned(), sha256.to_owned(), size))
}

#[cfg(test)]
mod extension_slot_tests {
    use super::extension_slot;
    use serde_json::json;

    fn manifest(url: &str, sha256: &str, size: u64) -> serde_json::Value {
        json!({ "zen": { "versionName": "1.5.0", "url": url, "sha256": sha256, "size": size } })
    }

    #[test]
    fn reads_the_published_slot() {
        let slot = extension_slot(&manifest(
            "/releases/zen/outerlock-1.5.0.xpi",
            &"a".repeat(64),
            13003,
        ));
        assert_eq!(
            slot,
            Some((
                "/releases/zen/outerlock-1.5.0.xpi".to_owned(),
                "a".repeat(64),
                13003
            ))
        );
    }

    #[test]
    fn refuses_a_slot_that_points_outside_the_extension_channel() {
        assert!(extension_slot(&manifest(
            "/releases/android-runtime/outerlock-147.so",
            &"a".repeat(64),
            10
        ))
        .is_none());
        assert!(extension_slot(&manifest("/releases/zen/../secret", &"a".repeat(64), 10)).is_none());
    }

    #[test]
    fn refuses_a_slot_without_a_usable_digest_or_size() {
        assert!(extension_slot(&manifest("/releases/zen/x.xpi", "nope", 10)).is_none());
        assert!(extension_slot(&manifest("/releases/zen/x.xpi", &"a".repeat(64), 0)).is_none());
        assert!(extension_slot(&json!({})).is_none());
    }
}
