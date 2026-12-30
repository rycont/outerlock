//! Only platform-neutral WebAuthn transport and request correlation live here.
//! The browser/Android credential provider obtains the assertion; the Worker verifies it.
use crate::api::{Error, ORIGIN};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::time::Instant;

pub const CALLBACK_PREFIX: &str = "outerlock://auth#response=";
pub const MAX_CALLBACK: usize = 16 * 1024 + CALLBACK_PREFIX.len();
const MAX_FRAGMENT: usize = 12 * 1024;
const RP_ID: &str = "outerlock.rycont.workers.dev";

pub struct LoginAttempt {
    flow_id: String,
    public_key: Value,
    expires: Instant,
}

#[derive(Deserialize)]
pub struct BrowserResult {
    pub flow_id: String,
    pub assertion: Value,
}

/// Stable, non-reversible name for a login flow used as a local socket suffix.
pub fn flow_tag(flow: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(flow.as_bytes()))
}

pub fn valid_flow_id(value: &str) -> bool {
    (16..=128).contains(&value.len())
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
}

impl BrowserResult {
    #[cfg(target_os = "android")]
    pub fn native(flow_id: String, assertion: &str) -> Result<Self, Error> {
        if !valid_flow_id(&flow_id) || assertion.len() > MAX_CALLBACK {
            return Err(Error::Malformed);
        }
        let assertion: Value = serde_json::from_str(assertion).map_err(|_| Error::Malformed)?;
        if !assertion.is_object() {
            return Err(Error::Malformed);
        }
        Ok(Self { flow_id, assertion })
    }
    #[cfg(not(target_os = "android"))]
    pub fn parse(url: &str) -> Result<Self, Error> {
        let encoded = url.strip_prefix(CALLBACK_PREFIX).ok_or(Error::Malformed)?;
        if encoded.is_empty() || encoded.len() > MAX_CALLBACK - CALLBACK_PREFIX.len() {
            return Err(Error::Malformed);
        }
        let bytes = URL_SAFE_NO_PAD
            .decode(encoded)
            .map_err(|_| Error::Malformed)?;
        let result: Self = serde_json::from_slice(&bytes).map_err(|_| Error::Malformed)?;
        if !valid_flow_id(&result.flow_id) || !result.assertion.is_object() {
            return Err(Error::Malformed);
        }
        Ok(result)
    }
}

impl LoginAttempt {
    pub fn start(flow_id: String, public_key: Value, expires: Instant) -> Result<Self, Error> {
        let challenge = public_key
            .get("challenge")
            .and_then(Value::as_str)
            .ok_or(Error::Malformed)?;
        if !valid_flow_id(&flow_id)
            || challenge.len() > 180
            || !URL_SAFE_NO_PAD
                .decode(challenge)
                .is_ok_and(|v| (16..=128).contains(&v.len()))
            || public_key.get("rpId").and_then(Value::as_str) != Some(RP_ID)
            || public_key.get("userVerification").and_then(Value::as_str) != Some("required")
            || expires <= Instant::now()
        {
            return Err(Error::Malformed);
        }
        Ok(Self {
            flow_id,
            public_key,
            expires,
        })
    }
    #[cfg(not(target_os = "android"))]
    pub fn browser_url(&self) -> Result<String, Error> {
        let request = URL_SAFE_NO_PAD.encode(
            serde_json::to_vec(&json!({"flow_id": self.flow_id, "public_key": self.public_key}))
                .map_err(|_| Error::Malformed)?,
        );
        if request.len() > MAX_FRAGMENT {
            return Err(Error::Malformed);
        }
        Ok(format!("{ORIGIN}/auth/passkeys/app#request={request}"))
    }
    #[cfg(target_os = "android")]
    pub fn credential_options(&self) -> Result<String, Error> {
        let options = serde_json::to_string(&self.public_key).map_err(|_| Error::Malformed)?;
        if options.len() > MAX_FRAGMENT {
            return Err(Error::Malformed);
        }
        Ok(options)
    }
    pub fn flow_id(&self) -> &str {
        &self.flow_id
    }
    pub fn expires(&self) -> Instant {
        self.expires
    }
    /// The Worker verifies the assertion signature, challenge and platform origin.
    pub fn matches(&self, response: &BrowserResult) -> bool {
        response.flow_id == self.flow_id
            && Instant::now() < self.expires
            && response.assertion.is_object()
    }

    pub fn into_verify_request(self, result: BrowserResult) -> Value {
        result.assertion
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn only_the_matching_flow_reaches_verification() {
        let flow = "flow_abcdefghijklmnopq";
        let challenge = URL_SAFE_NO_PAD.encode([9u8; 32]);
        let attempt = LoginAttempt::start(
            flow.into(),
            json!({"challenge":challenge,"rpId":RP_ID,"userVerification":"required"}),
            Instant::now() + Duration::from_secs(60),
        )
        .unwrap();
        assert_eq!(attempt.flow_id(), flow);
        assert!(!attempt.matches(&BrowserResult {
            flow_id: "flow_a_previous_attempt".into(),
            assertion: json!({"id":"credential"}),
        }));
        assert!(attempt.matches(&BrowserResult {
            flow_id: flow.into(),
            assertion: json!({"id":"credential"}),
        }));
        let verify = attempt.into_verify_request(BrowserResult {
            flow_id: flow.into(),
            assertion: json!({"id":"credential"}),
        });
        assert_eq!(verify["id"], "credential");
    }
}
