use crate::{
    api::{AccessToken, Api, Error},
    model::{DisplayTarget, balance_text, duration_minutes, now_ms, open_time_text},
    passkey::{BrowserResult, LoginAttempt},
    platform::Platform,
};
use std::{
    sync::{
        Arc,
        mpsc::{self, RecvTimeoutError, Sender},
    },
    thread,
    time::{Duration, Instant},
};

/// 호스트 정책 스냅샷을 남기지 못했을 때의 안내. 잠금 상태 자체는 서버 판단을 따른다.
const HOST_POLICY_ERROR: &str = "잠금 결정을 호스트 정책 파일로 남기지 못했어요.";
/// 서버 판단을 받았는데도 기기에 적용하지 못했을 때의 안내. 뒤에 이유가 붙는다.
const APPLY_ERROR: &str = "기기에 적용하지 못했어요";
/// 서버 판단 자체를 받지 못했을 때의 안내.
const PHONE_ERROR: &str = "휴대폰이 잠겼는지 확인하지 못했어요.";
/// 기능 상태 이름. 서버는 이름 하나로 상태만 들고 있다.
const SOCIAL_MODE: &str = "social-mode";
// How often the controller re-checks whether the window is on screen.
const ACTIVE_POLL: Duration = Duration::from_millis(200);
/// The one refetch interval while the window is on screen. The timer and the push
/// both land in `sync`, and nothing else decides what the window shows.
const SYNC_INTERVAL: Duration = Duration::from_secs(30);

const BALANCE_UNREADABLE: &str = "잔액 오류";
const SESSION_EXPIRED: &str = "다시 로그인해 주세요";

#[derive(Clone, Default)]
pub struct View {
    pub signed_in: bool,
    pub busy: bool,
    pub social: bool,
    pub social_confirmed: bool,
    pub social_can_open: bool,
    pub emergency: bool,
    pub emergency_active: bool,
    /// "APK 132 · 런타임 133", when the platform can say what it runs.
    pub runtime_label: String,
    pub home: bool,
    pub balance: String,
    pub open_until: String,
    /// 열린 창이 지금 화면에 있는지. "지금 잠그기" 버튼이 이 값을 본다.
    pub open_active: bool,
    pub open_targets: Vec<DisplayTarget>,
    /// What the unlock sheet can open one by one, and what is ticked there.
    pub catalog: Vec<crate::model::CatalogRow>,
    pub chosen: Vec<String>,
    pub status: String,
    /// Shizuku 셸이 응답하지 않을 때의 안내. 비어 있으면 카드를 띄우지 않는다.
    pub shizuku_problem: String,
    /// 폰에서 Shizuku 셸이 붙어 있는지. None이면 이 플랫폼이 답할 수 없다.
    pub shizuku_connected: Option<bool>,
    /// 호스트 훅 등록 확인 결과와, 안내를 제공해도 되는 설치인지.
    #[cfg(not(target_os = "android"))]
    pub host_hook: crate::desktop::hosthook::Verdict,
    #[cfg(not(target_os = "android"))]
    pub host_hook_guidance: bool,
    #[cfg(not(target_os = "android"))]
    pub host_hook_checking: bool,
    /// "없음"은 30초만 신선하다. 그때까지 카드가 살아 있고, 지나면 확인 전으로 돌아간다.
    #[cfg(not(target_os = "android"))]
    pub host_hook_expires: Option<Instant>,
}
pub enum Command {
    SignIn,
    AuthResult(BrowserResult),
    #[cfg(target_os = "android")]
    AuthAborted(String, bool),
    Social(String),
    /// Tick or untick one catalog entry in the unlock sheet.
    ToggleTarget(String),
    SocialOff,
    LockNow,
    Home,
    Emergency(String),
    RetryShizuku,
    /// 설치 버튼: 서버가 게시한 브라우저 확장을 확인하고 브라우저로 연다.
    InstallExtension,
    /// 서버가 잠금 변경을 밀어 줬다.
    LockChanged,
    /// 호스트 등록 항목 확인을 시작한다(포털 선택기는 작업 스레드에서 연다).
    CheckHostHook,
    /// 확인 결과. 작업 스레드가 돌려준다.
    #[cfg(not(target_os = "android"))]
    HostHookChecked(crate::desktop::hosthook::Verdict),
    /// 사용자가 "설정 파일이 없다"고 알렸다. 없는 것을 확인한 것은 아니다.
    ReportMissingHostFile,
}
struct Controller {
    api: Api,
    platform: Arc<dyn Platform>,
    view: View,
    token: Option<AccessToken>,
    login: Option<LoginAttempt>,
    auth_tx: Sender<Command>,
    /// When the next refetch is due. The push moves it to now; nothing else does.
    next_sync: Instant,
    /// The server pushed a lock change: the next refetch answers it with a
    /// notification built from the response, never from the timer.
    push_pending: bool,
    auth_missing: bool,
    /// What the open window covers, as the server last named it. The apply needs
    /// it to release what the previous lock put down.
    open_packages: std::collections::BTreeSet<String>,
    /// Everything the server manages, read with the device's own authority, so
    /// a full unlock releases what the last lock put down even with no session.
    catalog_packages: std::collections::BTreeSet<String>,
    /// Entries ticked in the unlock sheet. Empty means "everything".
    chosen: std::collections::BTreeSet<String>,
    /// Which check refused the last login attempt, so the screen can name it.
    login_problem: Option<String>,
    /// 이번 실행에서 Health Connect에 이미 넘긴 기록 id. 서버가 준 구간을
    /// 매번 다시 읽으므로, 같은 기록을 두 번 넘기지 않도록 여기서 거른다.
    #[cfg(target_os = "android")]
    health_written: std::collections::BTreeSet<String>,
    /// 서버 카탈로그의 CLI 이름들. 재잠금 정리의 대상 목록이다.
    #[cfg(not(target_os = "android"))]
    cli_targets: Vec<String>,
}

pub fn run(
    platform: Arc<dyn Platform>,
    publish: impl FnMut(View) -> bool + Send + 'static,
) -> Sender<Command> {
    run_with_api(platform, Api::new(), publish)
}

fn run_with_api(
    platform: Arc<dyn Platform>,
    api: Api,
    mut publish: impl FnMut(View) -> bool + Send + 'static,
) -> Sender<Command> {
    let (tx, commands) = mpsc::channel();
    let auth_tx = tx.clone();
    thread::spawn(move || {
        let mut c = Controller {
            api,
            platform,
            view: View::default(),
            token: None,
            login: None,
            auth_tx,
            next_sync: Instant::now(),
            push_pending: false,
            auth_missing: false,
            open_packages: std::collections::BTreeSet::new(),
            catalog_packages: std::collections::BTreeSet::new(),
            chosen: std::collections::BTreeSet::new(),
            login_problem: None,
            #[cfg(target_os = "android")]
            health_written: std::collections::BTreeSet::new(),
            #[cfg(not(target_os = "android"))]
            cli_targets: Vec::new(),
        };
        // A saved session decides the first screen. This reads local storage only:
        // the window opens signed in instead of showing the sign-in card while the
        // first owner read is still waiting for the activity to resume.
        if c.restore_token().is_ok() {
            c.view.signed_in = c.token.is_some();
        }
        if !publish(c.view.clone()) {
            return;
        }
        // 안내 자격은 페이로드 검사라 포털 없이도 알 수 있다. 기억한 문서가 있으면
        // 피커를 열지 않고 조용히 다시 확인한다.
        #[cfg(not(target_os = "android"))]
        {
            c.view.host_hook_guidance = crate::desktop::hosthook_portal::guidance_available();
            if let Some(id) = crate::desktop::hosthook_store::remembered() {
                let tx = c.auth_tx.clone();
                thread::spawn(move || {
                    let verdict = match crate::desktop::hosthook_portal::recheck(&id) {
                        // 이번에 못 읽었어도 지난 확인이 찾은 것은 남긴다.
                        crate::desktop::hosthook::Verdict::Unverified
                        | crate::desktop::hosthook::Verdict::FileNotRead => {
                            crate::desktop::hosthook::Verdict::PreviousEntryPresent
                        }
                        other => other,
                    };
                    if matches!(
                        verdict,
                        crate::desktop::hosthook::Verdict::EntryAbsent
                            | crate::desktop::hosthook::Verdict::OtherHookEntry
                    ) {
                        crate::desktop::hosthook_store::forget();
                    }
                    let _ = tx.send(Command::HostHookChecked(verdict));
                });
            }
        }
        // 잠금이 바뀌면 서버가 밀어 준다. 창이 떠 있는 동안만 돈다.
        c.platform.watch_lock_changes(c.auth_tx.clone());
        loop {
            // 신선도가 지난 "없음"은 확인 전으로 돌린다.
            #[cfg(not(target_os = "android"))]
            if let Some(expires) = c.view.host_hook_expires
                && Instant::now() >= expires
            {
                c.view.host_hook = c.view.host_hook.after_snapshot_expiry();
                c.view.host_hook_expires = None;
                if !publish(c.view.clone()) {
                    break;
                }
            }
            let next = c
                .next_sync
                .min(c.login.as_ref().map_or(c.next_sync, LoginAttempt::expires));
            #[cfg(not(target_os = "android"))]
            let next = next.min(c.view.host_hook_expires.unwrap_or(next));
            match commands.recv_timeout(next.saturating_duration_since(Instant::now())) {
                Ok(command) => {
                    c.view.status.clear();
                    c.view.busy = true;
                    if !publish(c.view.clone()) {
                        break;
                    }
                    if let Err(e) = c.command(command) {
                        c.view.status = error_message(e).into();
                    }
                    c.view.busy = false;
                }
                Err(RecvTimeoutError::Disconnected) => break,
                Err(RecvTimeoutError::Timeout) => {
                    if !c.scheduled(&mut publish) {
                        break;
                    }
                }
            }
            if !publish(c.view.clone()) {
                break;
            }
        }
    });
    tx
}
impl Controller {
    fn command(&mut self, command: Command) -> Result<(), Error> {
        match command {
            // 확인은 사람이 파일을 고르는 시간만큼 걸린다. 컨트롤러 스레드를 막으면
            // 창이 멈추므로 작업 스레드에서 돌리고 결과만 되받는다.
            Command::CheckHostHook => {
                #[cfg(not(target_os = "android"))]
                {
                    if self.view.host_hook_checking {
                        return Ok(());
                    }
                    self.view.host_hook_checking = true;
                    let tx = self.auth_tx.clone();
                    std::thread::spawn(move || {
                        let verdict = crate::desktop::hosthook_portal::readback(&|id| {
                            crate::desktop::hosthook_store::remember(id)
                        });
                        let _ = tx.send(Command::HostHookChecked(verdict));
                    });
                }
            }
            #[cfg(not(target_os = "android"))]
            Command::HostHookChecked(verdict) => {
                self.view.host_hook = verdict;
                self.view.host_hook_checking = false;
                self.view.host_hook_expires =
                    matches!(
                        verdict,
                        crate::desktop::hosthook::Verdict::EntryAbsent
                            | crate::desktop::hosthook::Verdict::OtherHookEntry
                    )
                    .then(|| Instant::now() + Duration::from_secs(30));
            }
            Command::ReportMissingHostFile => {
                #[cfg(not(target_os = "android"))]
                {
                    self.view.host_hook = crate::desktop::hosthook::Verdict::ReportedNoConfig;
                    self.view.host_hook_checking = false;
                }
            }
            Command::LockNow => {
                // 서버가 지금 상태를 다시 읽고 닫는다. 늦게 도착한 클릭도 안전하다.
                if self.view.signed_in
                    && self.view.open_active
                    && self.restore_token().is_ok()
                    && let Some(token) = &self.token
                {
                    // The button sends the request; the window shows whatever the
                    // server answers on the next read, never a local guess.
                    let _ = self.api.lock_now(token);
                }
                // Conflict, lost response, or success: re-read only. Never resend a POST.
                self.next_sync = Instant::now();
            }
            Command::SignIn => {
                if self.view.signed_in {
                    return Ok(());
                }
                self.login = None;
                let new = (|| {
                    let options = self.api.login_options()?;
                    let now = now_ms().ok_or(Error::Store)?;
                    let remaining = options
                        .expires_at
                        .checked_sub(now)
                        .filter(|ms| (1..=120_000).contains(ms))
                        .ok_or(Error::Malformed)?;
                    if let Err(problem) = crate::passkey::check_login_options(
                        &options.flow_id,
                        &options.public_key,
                        remaining as i64,
                    ) {
                        self.login_problem = Some(problem.to_owned());
                        return Err(Error::Malformed);
                    }
                    self.login_problem = None;
                    LoginAttempt::start(
                        options.flow_id,
                        options.public_key,
                        Instant::now() + Duration::from_millis(remaining),
                    )
                })();
                let Ok(attempt) = new else {
                    self.view.status = format!(
                        "로그인을 시작하지 못했어요 ({}). 다시 로그인해 보세요.",
                        self.login_problem.as_deref().unwrap_or("network")
                    );
                    return Ok(());
                };
                if self
                    .platform
                    .begin_passkey(&attempt, self.auth_tx.clone())
                    .is_err()
                {
                    self.view.status = "패스키를 열지 못했어요. 다시 로그인해 보세요.".into();
                    return Ok(());
                }
                self.login = Some(attempt);
            }
            Command::AuthResult(result) => self.complete_login(result),
            #[cfg(target_os = "android")]
            Command::AuthAborted(flow_id, cancelled) => {
                if self
                    .login
                    .as_ref()
                    .is_some_and(|login| login.flow_id() == flow_id)
                {
                    self.login = None;
                    self.view.status = if cancelled {
                        "패스키 확인을 취소했어요.".into()
                    } else {
                        "패스키로 본인인지 확인하지 못했어요. 다시 로그인해 보세요.".into()
                    };
                }
            }
            Command::Home => {
                if !self.platform.is_phone() {
                    return Err(Error::Store);
                }
                let _guard = HOME_SYNC.lock().map_err(|_| Error::Store)?;
                self.platform
                    .register_home(&uuid::Uuid::new_v4().to_string())?;
                self.read_home();
            }
            Command::LockChanged => {
                // The server said the lock changed. One refetch answers it, and the
                // notification carries what that response said.
                self.push_pending = true;
                self.next_sync = Instant::now();
            }
            Command::InstallExtension => {
                if let Ok(url) = self.api.extension_install() {
                    let _ = self.platform.open_uri(&url);
                }
            }
            Command::RetryShizuku => {
                // The card is an invitation to try again. Talking to Shizuku is also
                // what makes Shizuku show its permission dialog when the grant
                // is missing, so the retry is the request.
                self.view.shizuku_problem.clear();
                self.view.status.clear();
                self.next_sync = Instant::now();
            }
            action => {
                self.restore_token()?;
                let token = self.token.as_ref().ok_or(Error::Credentials)?;
                match action {
                    Command::Social(minutes) => {
                        let Some(minutes) = duration_minutes(&minutes) else {
                            self.bad_minutes();
                            return Ok(());
                        };
                        // 사회적상황모드는 화면을 고르는 상태일 뿐 요금을 정하지 않는다.
                        // 이 해제는 평소의 1배 해제다.
                        let rate = crate::model::NORMAL;
                        // Nothing ticked means the whole catalog, which is what the
                        // button meant before there was a picker.
                        let targets: Vec<String> = self.chosen.iter().cloned().collect();
                        self.api.unlock(token, minutes, rate, &targets)?;
                    }
                    Command::ToggleTarget(package) => {
                // The picker never reaches the network; it only decides what the
                // next unlock asks for.
                if !self.chosen.remove(&package) {
                    self.chosen.insert(package);
                }
                self.view.chosen = self.chosen.iter().cloned().collect();
                return Ok(());
            }
            Command::SocialOff => {
                        // 서버는 스위치를 보관할 뿐 그 뜻을 모른다. 모드를 끄는 쪽이
                        // 그 모드가 연 창도 닫는다.
                        self.api.feature_off(token, SOCIAL_MODE)?;
                        let _ = self.api.lock_now(token);
                    }
                    Command::Emergency(minutes) => {
                        let Some(minutes) = duration_minutes(&minutes) else {
                            self.bad_minutes();
                            return Ok(());
                        };
                        self.api.unlock(token, minutes, crate::model::EMERGENCY, &[])?;
                        self.view.emergency_active = true;
                    }
                    _ => unreachable!(),
                }
                // The button sent the request. What the window shows comes from the
                // refetch that follows, never from the click.
                self.next_sync = Instant::now();
            }
        }
        Ok(())
    }
    fn scheduled(&mut self, publish: &mut impl FnMut(View) -> bool) -> bool {
        let now = Instant::now();
        if self
            .login
            .as_ref()
            .is_some_and(|login| login.expires() <= now)
        {
            self.login = None;
        }
        if !self.platform.ui_is_active() {
            // The window is not on screen yet: Android starts this thread inside
            // onCreate, before onResume. Poll the flag instead of sleeping a
            // whole interval, so the first refetch follows the resume.
            self.next_sync = now + ACTIVE_POLL;
            return true;
        }
        if self.next_sync <= now {
            self.next_sync = now + SYNC_INTERVAL;
            return self.sync(publish);
        }
        true
    }

    /// The one refetch: the timer calls it, the push calls it, and every value the
    /// window shows comes from what the server answers here.
    fn sync(&mut self, publish: &mut impl FnMut(View) -> bool) -> bool {
        if self.restore_token().is_err() {
            return true;
        }
        // The balance is the value on every screen, so it is read and painted first;
        // the slower reads follow inside the same refetch.
        self.sync_balance();
        if !publish(self.view.clone()) {
            return false;
        }
        self.sync_lock();
        self.sync_owner();
        true
    }
    fn complete_login(&mut self, result: BrowserResult) {
        if !self
            .login
            .as_ref()
            .is_some_and(|login| login.matches(&result))
        {
            return;
        }
        let Some(login) = self.login.take() else {
            return;
        };
        let flow_id = login.flow_id().to_owned();
        let stored = self
            .api
            .verify_login(&flow_id, login.into_verify_request(result))
            .and_then(|token| {
                self.platform.save_session(&token.serialize()?)?;
                Ok(token)
            });
        match stored {
            Ok(token) => {
                self.token = Some(token);
                self.view.signed_in = true;
                self.auth_missing = false;
                self.next_sync = Instant::now();
            }
            Err(Error::Store) => {
                self.view.status = "로그인 정보를 저장하지 못했어요. 다시 로그인해 보세요.".into()
            }
            Err(_) => {
                self.view.status = "패스키 로그인을 완료하지 못했어요. 다시 로그인해 보세요.".into()
            }
        }
    }
    fn restore_token(&mut self) -> Result<(), Error> {
        if self.token.as_ref().is_some_and(AccessToken::fresh) {
            return Ok(());
        }
        self.token = None;
        if self.auth_missing {
            return Ok(());
        }
        // A store that cannot hand the session back is the same as no session:
        // the window shows the sign-in card instead of retrying forever.
        self.token = load_saved_session(self.platform.as_ref()).unwrap_or_default();
        self.auth_missing = self.token.is_none();
        Ok(())
    }
    /// The balance is the one value the window shows on every screen, so it is
    /// read and published on its own, before the slower owner reads.
    fn sync_balance(&mut self) {
        if self.restore_token().is_err() {
            return;
        }
        if self.token.is_none() {
            self.view.signed_in = false;
            self.view.balance.clear();
            self.view.open_until.clear();
            self.view.open_active = false;
            self.view.open_targets.clear();
            self.view.social = false;
            self.view.social_confirmed = false;
            self.view.emergency = false;
            self.view.emergency_active = false;
            return;
        }
        self.view.signed_in = true;
        if self.view.runtime_label.is_empty()
            && let Some(label) = self.platform.runtime_label()
        {
            self.view.runtime_label = label;
        }
        // 긴급 해제는 서버의 견적과 무관하게 언제나 열 수 있는 2배 해제다.
        self.view.emergency = true;
        // A balance that never arrives leaves the screen saying it is still
        // checking, so a failed read has to say so instead.
        match self
            .token
            .as_ref()
            .map(|token| self.api.balance(token))
        {
            Some(Ok(seconds)) => self.view.balance = balance_text(seconds),
            Some(Err(Error::Http(401))) => {
                // The server does not know this session: it is gone, so the
                // window has to offer the passkey card instead of a dead number.
                self.token = None;
                self.auth_missing = true;
                // The saved session is what the server no longer knows, so it goes
                // too; otherwise every restart offers the same dead token.
                let _ = self.platform.save_session("");
                self.view.signed_in = false;
                self.view.balance.clear();
                self.view.status = SESSION_EXPIRED.to_string();
            }
            Some(Err(_)) => self.view.balance = BALANCE_UNREADABLE.to_string(),
            None => {}
        }
    }
    fn sync_owner(&mut self) {
        if self.restore_token().is_err() {
            return;
        }
        let Some(token) = self.token.as_ref() else {
            return;
        };
        self.view.social_confirmed = false;
        if let Ok(enabled) = self.api.feature_state(token, SOCIAL_MODE) {
            self.view.social_confirmed = true;
            self.view.social = enabled;
            self.view.social_can_open = enabled;
        }
        // 한 번의 읽기로 열린 창과 지금 열면 얼마인지를 함께 받는다.
        if let Ok(view) = self.api.unlock_view(token) {
            self.view.open_until.clear();
            self.view.open_active = false;
            self.view.open_targets.clear();
            self.open_packages = view.open.android_targets().map(str::to_string).collect();
            // 긴급 해제는 언제나 쓸 수 있고, 지금 열려 있는 창이 긴급한 것인지는
            // 열린 창의 요율이 말한다.
            self.view.emergency_active = crate::model::is_emergency(view.rate);
            if let Some((until, remaining, labels)) = view.open.active(self.platform.is_phone(), |p| {
                self.platform.application_label(p)
            })
            && let Some(datetime) = i64::try_from(until)
                .ok()
                .and_then(chrono::DateTime::from_timestamp_millis)
            && let Some(as_of) = i64::try_from(until - remaining)
                .ok()
                .and_then(chrono::DateTime::from_timestamp_millis)
            {
                self.view.open_until = open_time_text(
                    as_of.with_timezone(&chrono::Local),
                    datetime.with_timezone(&chrono::Local),
                );
                self.view.open_targets = labels;
                self.view.open_active = true;
            }
        }
        if self.platform.is_phone() {
            self.read_home();
        }
    }
    fn sync_lock(&mut self) {
        // 적용 잠금이 중독됐다고 영원히 아무것도 하지 않으면 그 사실조차 보이지 않는다.
        // 이전 스레드가 패닉한 뒤에도 다시 시도한다.
        if self.platform.is_phone() && !self.platform.owner_paired() {
            return;
        }
        if !self.platform.is_phone() && self.token.is_none() {
            return;
        }
        if self.platform.is_phone() {
            // The device keeps its own secret for this read, so it works with no
            // session at all. Registering is what hands it over the first time.
            // A token that changed is a token the server cannot deliver to, and it
            // drops the device row on the first refused send, so the address is
            // re-registered whenever it differs from the one already handed over.
            if let Some(push) = self.platform.push_token()
                && (self.platform.device_secret().is_none()
                    || !self.platform.push_is_registered(&push))
                && let Some(token) = self.token.as_ref()
                && let Ok((_, secret)) = self.api.register_device(token, &push)
            {
                let _ = self.platform.save_device_secret(&secret);
                self.platform.mark_push_registered(&push);
            }
            if let Ok(names) = self.api.catalog(self.platform.device_secret().as_deref()) {
                self.catalog_packages = names.into_iter().collect();
            }
        }
        let state = match self
            .api
            .lock_state(self.token.as_ref(), self.platform.device_secret().as_deref())
        {
            Ok(state) => state,
            Err(_) => {
                // 서버 판단을 못 받았으면 기기 적용도 하지 못한 것이다.
                // 이 경로가 조용하면 화면은 해제된 것처럼 보이고 기기는 잠긴 채로 남는다.
                if self.platform.is_phone() && self.view.status.is_empty() {
                    self.view.status = PHONE_ERROR.into();
                }
                return;
            }
        };
        if self.platform.is_phone() {
            // The sheet offers exactly what the server says must be locked now.
            self.view.catalog = state
                .packages
                .iter()
                .map(|package| crate::model::CatalogRow {
                    package: package.clone(),
                    label: self
                        .platform
                        .application_label(package)
                        .unwrap_or_else(|| package.clone()),
                })
                .collect();
            self.chosen.retain(|name| state.packages.contains(name));
            self.view.chosen = self.chosen.iter().cloned().collect();
        }
        // The lock covers the device apply only. Holding it across the network
        // read above froze the window whenever the background thread held it.
        let _policy_guard = POLICY_APPLY
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if self.platform.is_phone() {
            let mut known = self.catalog_packages.clone();
            known.extend(self.open_packages.iter().cloned());
            if let Err(reason) = self.platform.reconcile_phone(&state, &known) {
                self.view.status = format!("{} · {}", APPLY_ERROR, reason);
                self.view.shizuku_problem = reason.clone();
                // 적용이 실패한 이유를 화면이 그대로 보여준다. 여기서 다시 읽지 않는다.
                self.view.shizuku_connected = self.platform.shizuku_connected();
                return;
            }
            if self.view.status.starts_with(APPLY_ERROR) || self.view.status == PHONE_ERROR {
                self.view.status.clear();
            }
            self.view.shizuku_problem.clear();
            self.view.shizuku_connected = self.platform.shizuku_connected();
            #[cfg(target_os = "android")]
            self.write_health(&state);
        }
        if !self.platform.is_phone() {
            // 게시 실패는 해제가 아니다. 이전 스냅샷을 그대로 두고 상태만 알린다.
            if self.platform.publish_host_policy(&state).is_err() && self.view.status.is_empty() {
                self.view.status = HOST_POLICY_ERROR.into();
            }
            // 대상 목록은 카탈로그에서 온다. 앱은 프로세스를 보지 않고, 호스트 훅이
            // 이 목록에 있는 이름의 프로세스에만 스스로 타이머를 건다.
            #[cfg(not(target_os = "android"))]
            {
                if let Some(token) = self.token.as_ref()
                    && let Ok(names) = self.api.cli_catalog(token)
                {
                    self.cli_targets = names;
                }
                crate::desktop::reap::observe(state.locked, &state.cli, &self.cli_targets);
            }
        }
        // The notification answers the push, and it carries the state the server
        // just returned. A timer never produces one.
        if std::mem::take(&mut self.push_pending) {
            self.platform.notify(state.locked);
        }
    }
    /// 식단·음주 기록을 Health Connect로 넘긴다. 폰에서만 하는 일이고,
    /// 앱은 기록을 만들지 않는다: 서버가 준 것을 그대로 전달할 뿐이다.
    #[cfg(target_os = "android")]
    fn write_health(&mut self, _: &crate::model::LockState) {
        let records = match self
            .api
            .health_records(self.token.as_ref(), self.platform.device_secret().as_deref())
        {
            Ok(records) => records,
            Err(_) => return,
        };
        let fresh: Vec<_> = records
            .into_iter()
            .filter(|record| !self.health_written.contains(&record.id))
            .collect();
        if fresh.is_empty() {
            return;
        }
        match self.platform.write_health_records(&fresh) {
            Ok(()) => {
                for record in &fresh {
                    self.health_written.insert(record.id.clone());
                }
                // 무한히 들고 있지 않는다. 서버가 주는 구간이 30일이라 이보다
                // 오래된 id를 다시 볼 일은 없다.
                while self.health_written.len() > 2048 {
                    let oldest = self.health_written.iter().next().cloned();
                    match oldest {
                        Some(id) => {
                            self.health_written.remove(&id);
                        }
                        None => break,
                    }
                }
                crate::alog!("health: {}개를 Health Connect로 넘겼다", fresh.len());
            }
            // 셸이 아직 이 기능을 모르는 런타임이면 호출이 실패한다. 그건
            // 화면에 띄울 일이 아니라 기록이 안 넘어간 이유를 로그에 남기는 일이다.
            Err(reason) => crate::alog!("health: 넘기지 못했다: {reason}"),
        }
    }
    fn read_home(&mut self) {
        self.view.home = self.platform.has_home();
    }
    fn bad_minutes(&mut self) {
        self.view.status = "1분에서 525,600분 사이로 입력하세요.".into();
    }
}

fn error_message(error: Error) -> &'static str {
    match error {
        Error::Credentials | Error::Http(401 | 403) => {
            "로그인 상태와 잠금 상태를 확인한 뒤 다시 시도해 보세요."
        }
        Error::Http(409) => "이미 잠금이 풀렸거나 남은 시간이 부족해요.",
        Error::Store => "기기에서 요청을 확인하지 못했어요. 기기의 권한과 연결 상태를 확인하세요.",
        Error::Network | Error::Malformed | Error::Http(_) => {
            "결과를 확인하지 못했어요. 다시 시도하기 전에 잠금 상태를 확인하세요."
        }
    }
}

static HOME_SYNC: std::sync::Mutex<()> = std::sync::Mutex::new(());
static POLICY_APPLY: std::sync::Mutex<()> = std::sync::Mutex::new(());
fn load_saved_session(platform: &dyn Platform) -> Result<Option<AccessToken>, Error> {
    let Some(saved) = platform.read_session()? else {
        return Ok(None);
    };
    match AccessToken::restore(&saved) {
        Ok(token) => Ok(Some(token)),
        Err(Error::Credentials) => Ok(None),
        Err(error) => Err(error),
    }
}
#[cfg(target_os = "android")]
pub fn phone_background(platform: &dyn Platform, work: i32) -> Result<(), Error> {
    let paired = platform.owner_paired();
    crate::alog!("background: work={work} paired={paired}");
    if !paired {
        return Ok(());
    }
    let api = Api::new();
    if work == 1 || work == 4 {
        // 4 is the push: the server said the lock changed, so refetch, apply, and
        // notify with the state that response carried. 1 is the periodic check.
        phone_reconcile(&api, platform, work == 4)?;
    }
    Ok(())
}

#[cfg(target_os = "android")]
pub fn phone_home_arrival(platform: &dyn Platform, id: &str) -> Result<(), Error> {
    let started = Instant::now();
    let _home_guard = HOME_SYNC.try_lock().map_err(|_| Error::Store)?;
    if !platform.current_home(id) || !platform.owner_paired() {
        return Err(Error::Store);
    }
    let api = Api::with_timeout(Duration::from_secs(3));
    let token = load_saved_session(platform)?.ok_or(Error::Credentials)?;
    if started.elapsed() > Duration::from_secs(4) || !platform.current_home(id) {
        return Err(Error::Store);
    }
    // 집에 도착하면 사회적 상황 모드는 꺼진다. 그 모드가 연 세션은 서버가 닫는다.
    api.feature_off(&token, SOCIAL_MODE)
}

/// 백그라운드에서도 기록이 Health Connect로 넘어가야 한다. 앱을 열 때만
/// 넘기면, 기록을 남긴 뒤 앱을 안 열면 헬스커넥트에 안 들어간 채로 남는다.
/// 최근 이틀치만 넘긴다: 그보다 오래된 기록은 앱을 열 때 정리된다.
#[cfg(target_os = "android")]
fn write_health_background(api: &Api, platform: &dyn Platform) {
    let records = match api.health_records(None, platform.device_secret().as_deref()) {
        Ok(records) => records,
        Err(error) => {
            crate::alog!("health: 기록을 읽지 못했다: {error:?}");
            return;
        }
    };
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as i64)
        .unwrap_or_default();
    let recent: Vec<_> = records
        .into_iter()
        .filter(|record| record.at >= now - 2 * 24 * 60 * 60 * 1000)
        .collect();
    if recent.is_empty() {
        return;
    }
    match platform.write_health_records(&recent) {
        Ok(()) => crate::alog!("health: {}개를 백그라운드에서 넘겼다", recent.len()),
        Err(reason) => crate::alog!("health: 넘기지 못했다: {reason}"),
    }
}

#[cfg(target_os = "android")]
#[cfg(target_os = "android")]
fn phone_reconcile(api: &Api, platform: &dyn Platform, notify: bool) -> Result<bool, Error> {
    let _guard = POLICY_APPLY.lock().map_err(|_| Error::Store)?;
    let policy = match api.lock_state(None, platform.device_secret().as_deref()) {
        Ok(policy) => policy,
        Err(error) => {
            crate::alog!("reconcile: lock state failed: {error:?}");
            return Err(Error::Store);
        }
    };
    crate::alog!("reconcile: locked={} packages={}", policy.locked, policy.packages.len());
    let outcome = platform.reconcile_phone(&policy, &std::collections::BTreeSet::new());
    crate::alog!(
        "reconcile: apply -> {}",
        match &outcome {
            Ok(()) => "applied and confirmed".to_string(),
            Err(reason) => format!("failed: {reason}"),
        }
    );
    outcome.map_err(|_| Error::Store)?;
    #[cfg(target_os = "android")]
    write_health_background(api, platform);
    if notify {
        platform.notify(policy.locked);
    }
    Ok(policy.locked)
}

#[cfg(test)]
mod session_tests {
    use super::*;
    use crate::passkey::LoginAttempt;
    use std::sync::Arc;
    use zeroize::Zeroizing;

    struct Fake {
        session: Option<String>,
    }
    impl Platform for Fake {
        fn is_phone(&self) -> bool {
            false
        }
        fn read_session(&self) -> Result<Option<Zeroizing<String>>, Error> {
            Ok(self.session.clone().map(Zeroizing::new))
        }
        fn save_session(&self, _: &str) -> Result<(), Error> {
            Ok(())
        }
        fn begin_passkey(&self, _: &LoginAttempt, _: Sender<Command>) -> Result<(), Error> {
            Err(Error::Store)
        }
        fn notify(&self, _: bool) {}
        // The window is not resumed yet when the controller starts on Android.
        fn ui_is_active(&self) -> bool {
            false
        }
    }

    fn first_view(session: Option<String>) -> View {
        let (tx, rx) = mpsc::channel();
        let _commands = run(Arc::new(Fake { session }), move |view| {
            tx.send(view).is_ok()
        });
        rx.recv_timeout(Duration::from_secs(5)).expect("first view")
    }

    #[test]
    fn a_saved_session_signs_in_before_the_first_network_read() {
        let expiry = now_ms().unwrap() + 3_600_000;
        let saved = format!(r#"{{"access_token":"test-owner","expires_at":{expiry}}}"#);
        assert!(first_view(Some(saved)).signed_in);
    }

    #[test]
    fn no_saved_session_shows_the_sign_in_card() {
        assert!(!first_view(None).signed_in);
    }
}

#[cfg(test)]
mod startup_tests {
    use super::*;
    use crate::passkey::LoginAttempt;
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};
    use zeroize::Zeroizing;

    /// A saved session the controller can restore without a network round trip.
    fn session() -> String {
        let expiry = now_ms().unwrap() + 3_600_000;
        format!(r#"{{"access_token":"test-owner","expires_at":{expiry}}}"#)
    }

    /// Serves the owner endpoints from memory and answers the feature read late.
    fn server(social_delay: Duration) -> String {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let base = format!("http://{}", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            for _ in 0..64 {
                let Ok((mut stream, _)) = listener.accept() else {
                    return;
                };
                let mut request = BufReader::new(&mut stream);
                let mut line = String::new();
                if request.read_line(&mut line).is_err() {
                    continue;
                }
                loop {
                    let mut header = String::new();
                    match request.read_line(&mut header) {
                        Ok(0) => break,
                        Ok(_) if header == "\r\n" => break,
                        Ok(_) => {}
                        Err(_) => break,
                    }
                }
                let path = line.split_whitespace().nth(1).unwrap_or_default().to_owned();
                let reply = match path.as_str() {
                    "/balance" => ("200 OK", r#"{"balanceSeconds":1500}"#.to_owned()),
                    "/feature-state" => {
                        std::thread::sleep(social_delay);
                        (
                            "200 OK",
                            r#"{"features":[{"name":"social-mode","enabled":true,"updatedAt":null}]}"#
                                .to_owned(),
                        )
                    }
                    "/unlock" => (
                        "200 OK",
                        r#"{"locked":false,"relockAt":1900000000000,"remainingMs":600000,"rate":1.0,"targets":[],"asOf":1899999400000}"#
                            .to_owned(),
                    ),
                    _ => ("404 Not Found", String::new()),
                };
                let extra = "";
                let _ = write!(
                    stream,
                    "HTTP/1.1 {}\r\n{extra}Content-Length: {}\r\nConnection: close\r\n\r\n{}",
                    reply.0,
                    reply.1.len(),
                    reply.1
                );
            }
        });
        base
    }

    struct Fake {
        active: Arc<AtomicBool>,
        session: String,
    }
    impl Platform for Fake {
        fn is_phone(&self) -> bool {
            false
        }
        fn ui_is_active(&self) -> bool {
            self.active.load(Ordering::SeqCst)
        }
        fn read_session(&self) -> Result<Option<Zeroizing<String>>, Error> {
            Ok(Some(Zeroizing::new(self.session.clone())))
        }
        fn save_session(&self, _: &str) -> Result<(), Error> {
            Ok(())
        }
        fn begin_passkey(&self, _: &LoginAttempt, _: Sender<Command>) -> Result<(), Error> {
            Err(Error::Store)
        }
        fn notify(&self, _: bool) {}
    }

    /// Runs the controller against the stub server and returns the receiver.
    fn start(base: &str, active: Arc<AtomicBool>) -> mpsc::Receiver<View> {
        let (tx, rx) = mpsc::channel();
        let _commands = run_with_api(
            Arc::new(Fake {
                active,
                session: session(),
            }),
            Api::at(base),
            move |view| tx.send(view).is_ok(),
        );
        rx
    }

    fn wait_for_balance(rx: &mpsc::Receiver<View>, limit: Duration) -> Duration {
        let started = Instant::now();
        loop {
            let left = limit
                .checked_sub(started.elapsed())
                .unwrap_or(Duration::ZERO);
            let view = rx
                .recv_timeout(left)
                .unwrap_or_else(|_| panic!("no balance within {limit:?}"));
            if !view.balance.is_empty() {
                return started.elapsed();
            }
        }
    }

    #[test]
    fn the_balance_is_read_as_soon_as_the_window_resumes() {
        // Android starts the controller inside onCreate, before onResume.
        let active = Arc::new(AtomicBool::new(false));
        let base = server(Duration::ZERO);
        let rx = start(&base, active.clone());
        std::thread::sleep(Duration::from_millis(80));
        let resumed = Instant::now();
        active.store(true, Ordering::SeqCst);
        let elapsed = wait_for_balance(&rx, Duration::from_secs(5));
        assert!(
            elapsed < Duration::from_secs(1),
            "the balance took {elapsed:?} after the window resumed ({resumed:?})"
        );
    }

    #[test]
    fn the_balance_paints_before_the_slow_owner_reads() {
        // the feature read answers 900ms late; the balance must not wait for it.
        let active = Arc::new(AtomicBool::new(true));
        let base = server(Duration::from_millis(900));
        let rx = start(&base, active);
        let elapsed = wait_for_balance(&rx, Duration::from_secs(5));
        assert!(
            elapsed < Duration::from_millis(700),
            "the balance waited {elapsed:?} for the other owner reads"
        );
    }
}
