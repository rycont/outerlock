use crate::{api::Error, controller::Command as AppCommand, passkey::LoginAttempt};
use std::collections::BTreeSet;
use std::sync::mpsc::Sender;
use zeroize::Zeroizing;

/// 기기 적용이 없는 플랫폼에서 돌려줄 문장. 안드로이드는 자기 문장을 따로 돌려준다.
const UNAVAILABLE: &str = "기기 적용을 지원하지 않아요";

pub trait Platform: Send + Sync + 'static {
    fn is_phone(&self) -> bool;
    fn application_label(&self, _: &str) -> Option<String> {
        None
    }
    /// What this install is actually running, when the platform can say.
    fn runtime_label(&self) -> Option<String> {
        // 이 바이너리가 게시될 때 정해진 시퀀스가 가장 정확하다. 그 값이 없는
        // 빌드(로컬 빌드, 이 기능 이전 바이너리)만 런처가 알려준 값을 쓴다.
        let built = option_env!("OUTERLOCK_BUILT_SEQUENCE").filter(|value| !value.is_empty());
        let sequence = match built {
            Some(sequence) => Some((*sequence).to_string()),
            None => std::env::var("OUTERLOCK_RUNTIME_SEQUENCE")
                .ok()
                .filter(|value| !value.is_empty() && value.chars().all(|c| c.is_ascii_digit())),
        };
        sequence.map(|value| format!("런타임 {value}"))
    }
    /// Opens an address in whatever this platform uses for links.
    fn open_uri(&self, url: &str) -> Result<(), Error> {
        // The phone opens links through its own intent bridge; until that is
        // wired, a platform that cannot open one says so instead of pretending.
        #[cfg(not(target_os = "android"))]
        let opened = open_in_browser(url).map(|_| ()).map_err(|_| Error::Network);
        #[cfg(target_os = "android")]
        let opened = {
            let _ = url;
            Err(Error::Network)
        };
        opened
    }
    fn signal_runtime_ready(&self) {}
    fn ui_is_active(&self) -> bool {
        true
    }
    fn read_session(&self) -> Result<Option<Zeroizing<String>>, Error>;
    /// The device's own secret for reading what it must enforce, if it has one.
    fn device_secret(&self) -> Option<String> {
        None
    }
    fn save_device_secret(&self, _: &str) -> Result<(), Error> {
        Ok(())
    }
    /// The push token this install was given, for registering the device.
    fn push_token(&self) -> Option<String> {
        None
    }
    /// Whether the token this install holds is the one already handed to the
    /// server. A token that changed is a token the server can no longer reach.
    fn push_is_registered(&self, _: &str) -> bool {
        false
    }
    fn mark_push_registered(&self, _: &str) {}
    fn save_session(&self, token: &str) -> Result<(), Error>;
    fn begin_passkey(
        &self,
        attempt: &LoginAttempt,
        commands: Sender<AppCommand>,
    ) -> Result<(), Error>;
    fn notify(&self, locked: bool);
    /// 잠금 변경을 서버가 밀어 주는 통로. 기본은 아무것도 하지 않는다.
    fn watch_lock_changes(&self, _: Sender<AppCommand>) {}
    /// 호스트 정책 스냅샷 게시. 기기에서는 호스트 리더가 없으니 아무것도 하지 않는다.
    fn publish_host_policy(&self, _: &crate::model::LockState) -> Result<(), Error> {
        Ok(())
    }
    fn reconcile_phone(
        &self,
        state: &crate::model::LockState,
        open: &BTreeSet<String>,
    ) -> Result<(), String> {
        self.apply_phone_policy(&state.packages, open).map(|_| ())
    }
    fn owner_paired(&self) -> bool {
        false
    }
    fn apply_phone_policy(
        &self,
        _: &BTreeSet<String>,
        _: &BTreeSet<String>,
    ) -> Result<Option<&'static str>, String> {
        Err(UNAVAILABLE.to_string())
    }
    fn register_home(&self, _: &str) -> Result<(), Error> {
        Err(Error::Store)
    }
    fn has_home(&self) -> bool {
        false
    }
    /// 폰에서 Shizuku 셸이 붙어 있는지. 데스크톱에는 이 개념이 없어 답하지 않는다.
    fn shizuku_connected(&self) -> Option<bool> {
        None
    }
    #[cfg(target_os = "android")]
    fn current_home(&self, _: &str) -> bool {
        false
    }
}

#[cfg(not(target_os = "android"))]
pub mod desktop {
    use super::*;
    use std::{
        io::{Read, Write},
        process::{Command, Stdio},
        thread,
        time::{Duration, Instant},
    };

    #[derive(Default)]
    pub struct Desktop {
        auth: std::sync::Mutex<Option<std::sync::Arc<std::sync::atomic::AtomicBool>>>,
    }
    const ATTRS: [&str; 4] = [
        "application",
        "outerlock",
        "account",
        "outerlock-passkey-owner-desktop",
    ];
    /// PATH에서 도구를 찾는다. Flatpak 샌드박스에서는 런타임 경로가 다르다.
    pub(super) fn tool(name: &str) -> Option<std::path::PathBuf> {
        let path = std::env::var_os("PATH")?;
        std::env::split_paths(&path)
            .map(|dir| dir.join(name))
            .find(|candidate| candidate.is_file())
    }
    /// Secret Service 도구가 없는 샌드박스에서만 쓰는 세션 파일 자리.
    fn session_file() -> Option<std::path::PathBuf> {
        let root = std::env::var_os("XDG_DATA_HOME")
            .filter(|value| !value.is_empty())
            .map(std::path::PathBuf::from)
            .or_else(|| {
                std::env::var_os("HOME")
                    .filter(|value| !value.is_empty())
                    .map(|home| std::path::PathBuf::from(home).join(".local/share"))
            })?;
        Some(root.join("outerlock").join("session"))
    }
    fn secret_tool(mode: &str, stdin: Option<&str>) -> Result<Option<Zeroizing<String>>, Error> {
        let mut command = Command::new(tool("secret-tool").ok_or(Error::Store)?);
        command.arg(mode);
        if mode == "store" {
            command.arg("--label=Outerlock desktop login");
        }
        let mut child = command
            .args(ATTRS)
            .stdin(if stdin.is_some() {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| Error::Store)?;
        let result = (|| {
            if let Some(value) = stdin {
                child
                    .stdin
                    .take()
                    .ok_or(Error::Store)?
                    .write_all(value.as_bytes())
                    .map_err(|_| Error::Store)?;
            }
            let started = Instant::now();
            let status = loop {
                if let Some(status) = child.try_wait().map_err(|_| Error::Store)? {
                    break status;
                }
                if started.elapsed() > Duration::from_secs(6) {
                    return Err(Error::Store);
                }
                thread::sleep(Duration::from_millis(15));
            };
            if status.code() == Some(1) && matches!(mode, "lookup" | "clear") {
                return Ok(None);
            }
            if !status.success() {
                return Err(Error::Store);
            }
            let mut output = Zeroizing::new(String::new());
            child
                .stdout
                .take()
                .ok_or(Error::Store)?
                .take(4097)
                .read_to_string(&mut output)
                .map_err(|_| Error::Store)?;
            if output.len() > 4096 {
                return Err(Error::Store);
            }
            Ok(Some(Zeroizing::new(output.trim().to_owned())))
        })();
        if result.is_err() {
            let _ = child.kill();
            let _ = child.wait();
        }
        result
    }
    impl Platform for Desktop {
        fn signal_runtime_ready(&self) {
            use std::os::fd::FromRawFd;
            use std::os::unix::net::UnixStream;
            const FD: i32 = 198;
            if std::env::var("OUTERLOCK_BOOTSTRAP_READY_FD")
                .ok()
                .as_deref()
                != Some("198")
            {
                return;
            }
            if !std::fs::read_link("/proc/self/fd/198")
                .ok()
                .is_some_and(|link| link.as_os_str().as_encoded_bytes().starts_with(b"socket:["))
            {
                return;
            }
            // The launcher transfers the socket at a reserved descriptor and the platform owns it once.
            let mut socket = unsafe { UnixStream::from_raw_fd(FD) };
            let _ = socket.set_write_timeout(Some(Duration::from_millis(500)));
            let _ = socket.write_all(b"R");
        }
        fn is_phone(&self) -> bool {
            false
        }
        fn read_session(&self) -> Result<Option<Zeroizing<String>>, Error> {
            if tool("secret-tool").is_some() {
                return secret_tool("lookup", None);
            }
            let Some(path) = session_file() else {
                return Ok(None);
            };
            let Ok(text) = std::fs::read_to_string(&path) else {
                return Ok(None);
            };
            let text = text.trim();
            if text.is_empty() || text.len() > 4096 {
                return Ok(None);
            }
            Ok(Some(Zeroizing::new(text.to_owned())))
        }
        fn save_session(&self, token: &str) -> Result<(), Error> {
            if tool("secret-tool").is_some() {
                return secret_tool("store", Some(token)).map(|_| ());
            }
            // 샌드박스에는 Secret Service 도구가 없다. 소유자만 읽는 파일로 보관한다.
            use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
            let path = session_file().ok_or(Error::Store)?;
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent).map_err(|_| Error::Store)?;
            }
            let mut file = std::fs::OpenOptions::new()
                .create(true)
                .write(true)
                .truncate(true)
                .mode(0o600)
                .open(&path)
                .map_err(|_| Error::Store)?;
            file.write_all(token.as_bytes()).map_err(|_| Error::Store)?;
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))
                .map_err(|_| Error::Store)
        }
        fn begin_passkey(
            &self,
            attempt: &LoginAttempt,
            commands: Sender<AppCommand>,
        ) -> Result<(), Error> {
            use std::sync::{
                Arc,
                atomic::{AtomicBool, Ordering},
            };
            let mut auth = self.auth.lock().map_err(|_| Error::Store)?;
            if let Some(previous) = auth.take() {
                previous.store(true, Ordering::Release);
            }
            let cancelled = Arc::new(AtomicBool::new(false));
            let browser_url = attempt.browser_url()?;
            let listener = crate::desktop::auth::listen(attempt, commands, cancelled.clone())?;
            let opened = open_in_browser(&browser_url);
            match opened {
                Ok(mut child) => {
                    *auth = Some(cancelled);
                    thread::spawn(move || {
                        let _ = child.wait();
                    });
                    // The listener thread owns socket cleanup and exits after the flow expires.
                    drop(listener);
                    Ok(())
                }
                Err(_) => {
                    cancelled.store(true, Ordering::Release);
                    Err(Error::Store)
                }
            }
        }
        fn publish_host_policy(&self, state: &crate::model::LockState) -> Result<(), Error> {
            crate::desktop::network::publish(state).map_err(|_| Error::Store)
        }
        /// 잠금 변경을 서버가 밀어 준다. 끊기면 잠시 쉬었다 다시 붙는다.
        fn watch_lock_changes(&self, commands: Sender<AppCommand>) {
            thread::spawn(move || {
                loop {
                    let api = crate::api::Api::with_timeout(Duration::from_secs(3600));
                    let sender = commands.clone();
                    let _ = api.stream_lock_changes(|| {
                        let _ = sender.send(AppCommand::LockChanged);
                    });
                    thread::sleep(Duration::from_secs(5));
                }
            });
        }
        fn notify(&self, locked: bool) {
            let Some(notify_send) = tool("notify-send") else {
                return;
            };
            if let Ok(mut child) = Command::new(notify_send)
                .args([
                    "Outerlock",
                    if locked {
                        "잠겼어요."
                    } else {
                        "잠금이 풀렸어요."
                    },
                ])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
            {
                thread::spawn(move || {
                    let _ = child.wait();
                });
            }
        }
    }
}

/// The desktop's own way of opening a link, without waiting for it to close.
#[cfg(not(target_os = "android"))]
fn open_in_browser(url: &str) -> std::io::Result<std::process::Child> {
    use std::process::Stdio;
    if let Some(opener) = desktop::tool("xdg-open") {
        return std::process::Command::new(opener)
            .arg(url)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn();
    }
    match desktop::tool("gdbus") {
        Some(gdbus) => std::process::Command::new(gdbus)
            .args([
                "call",
                "--session",
                "--dest",
                "org.freedesktop.portal.Desktop",
                "--object-path",
                "/org/freedesktop/portal/desktop",
                "--method",
                "org.freedesktop.portal.OpenURI.OpenURI",
                "",
                url,
                "{}",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn(),
        None => Err(std::io::Error::from(std::io::ErrorKind::NotFound)),
    }
}
