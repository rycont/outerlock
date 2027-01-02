#[cfg(target_os = "android")]
mod android;
#[cfg(target_os = "android")]
pub use android::shizuku::service as shell_service;
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
mod lock_plan;
mod api;
mod controller;
#[cfg(not(target_os = "android"))]
/// 데스크톱 전용 코드. 예제와 테스트가 포털 경로를 직접 돌려 볼 수 있게 공개한다.
#[cfg(not(target_os = "android"))]
pub mod desktop;
mod model;
mod passkey;
mod platform;
pub mod version;

use controller::{Command, View};
use model::Kind;
use platform::Platform;
use slint_kit::Router;
use std::sync::Arc;
use std::time::{Duration, Instant};

slint::include_modules!();

/// One screen of the window. The router keeps the stack; Slint only shows the current one.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Route {
    Home,
    Settings,
    Emergency,
    HostHook,
}

impl Route {
    fn screen(self) -> Screen {
        match self {
            Self::Home => Screen::Home,
            Self::Settings => Screen::Settings,
            Self::Emergency => Screen::Emergency,
            Self::HostHook => Screen::HostHook,
        }
    }
}

fn route(screen: Screen) -> Route {
    match screen {
        Screen::Home => Route::Home,
        Screen::Settings => Route::Settings,
        Screen::Emergency => Route::Emergency,
        Screen::HostHook => Route::HostHook,
    }
}

fn render(ui: &AppWindow, v: View) {
    // 트레이 아이콘은 열린 창이 없으면 잠금이다.
    #[cfg(not(target_os = "android"))]
    crate::desktop::tray::set_locked(!v.open_active);
    ui.set_signed_in(v.signed_in);
    ui.set_busy(v.busy);
    ui.set_social(v.social);
    ui.set_social_confirmed(v.social_confirmed);
    ui.set_social_can_open(v.social_can_open);
    ui.set_emergency_enabled(v.emergency);
    ui.set_emergency_active(v.emergency_active);
    ui.set_has_home(v.home);
    ui.set_balance(v.balance.into());
    ui.set_runtime_label(v.runtime_label.into());
    ui.set_open_until(v.open_until.into());
    ui.set_open_active(v.open_active);
    ui.set_open_targets(slint::ModelRc::new(slint::VecModel::from(
        v.open_targets
            .into_iter()
            .map(|entry| TargetRow {
                name: entry.name.clone().into(),
                kind: match entry.kind {
                    Kind::Android => TargetKind::Android,
                    Kind::Dns => TargetKind::Dns,
                    Kind::Network => TargetKind::Url,
                    Kind::Cli => TargetKind::Cli,
                },
                package: entry.name.into(),
                selected: false,
            })
            .collect::<Vec<_>>(),
    )));
    ui.set_unlock_targets(slint::ModelRc::new(slint::VecModel::from(
        v.catalog
            .iter()
            .map(|row| TargetRow {
                name: row.label.clone().into(),
                kind: TargetKind::Android,
                package: row.package.clone().into(),
                selected: v.chosen.iter().any(|name| name == &row.package),
            })
            .collect::<Vec<_>>(),
    )));
    ui.set_status(v.status.into());
    ui.set_shizuku_problem(v.shizuku_problem.into());
    #[cfg(not(target_os = "android"))]
    {
        use crate::desktop::hosthook;
        ui.set_host_hook_checking(v.host_hook_checking);
        ui.set_host_hook_status(
            hosthook::shows_card(v.host_hook)
                .then(|| v.host_hook.message())
                .flatten()
                .unwrap_or("")
                .into(),
        );
        ui.set_host_hook_line(
            hosthook::registration_line(v.host_hook_guidance, v.host_hook_checking, v.host_hook)
                .unwrap_or("")
                .into(),
        );
        ui.set_host_hook_command(
            hosthook::creation_command(v.host_hook_guidance, v.host_hook_checking, v.host_hook)
                .unwrap_or("")
                .into(),
        );
    }
    match v.shizuku_connected {
        Some(connected) => {
            ui.set_shizuku_known(true);
            ui.set_shizuku_connected(connected);
        }
        // 답을 못 받았으면 연결됨으로 그리지 않는다.
        None => ui.set_shizuku_known(false),
    }
}

thread_local! {
    // The controller publishes from its own thread; the router only ever runs on
    // the UI thread, so the window keeps it there for the projection to read.
    static NAVIGATION: std::cell::RefCell<Option<Router<Route>>> = const {
        std::cell::RefCell::new(None)
    };
}

fn with_router(f: impl FnOnce(&Router<Route>)) {
    NAVIGATION.with(|slot| {
        if let Some(router) = slot.borrow().as_ref() {
            f(router);
        }
    });
}

/// Return to the root screen, dropping everything above it.
fn pop_to(router: &Router<Route>, target: Route) {
    while router.current() != target {
        if !router.pop() {
            router.replace(target);
            return;
        }
    }
}

/// Screens that stop making sense leave by themselves; everything else stays where the user put it.
fn leave_stale_screen(ui: &AppWindow, router: &Router<Route>) {
    let current = router.current();
    if !ui.get_signed_in() && current != Route::Home {
        pop_to(router, Route::Home);
    }
}

pub fn valid_unlock_minutes(text: &str) -> bool {
    model::duration_minutes(text).is_some()
}

fn window(platform: Arc<dyn Platform>) -> Result<(), slint::PlatformError> {
    let ui = AppWindow::new()?;
    ui.set_phone(platform.is_phone());
    ui.on_valid_minutes(|s| valid_unlock_minutes(s.as_str()));

    let router = Router::new(Route::Home);
    let projected = ui.as_weak();
    let _projection = router.observe(move |navigation| {
        if let Some(ui) = projected.upgrade() {
            ui.set_screen(navigation.route().screen());
            ui.set_change(navigation.change().into());
        }
    });
    let pushed = router.clone();
    ui.on_navigate(move |screen| {
        let target = route(screen);
        if target != pushed.current() {
            pushed.push(target);
        }
    });
    // Android can report one Back press twice (callback and input queue). A
    // second pop inside this window is the same press, not a second screen.
    let popped = router.clone();
    let last_back = std::cell::Cell::new(Instant::now() - Duration::from_secs(1));
    let sheet = ui.as_weak();
    ui.on_back(move || {
        let now = Instant::now();
        if now.duration_since(last_back.get()) < Duration::from_millis(300) {
            return;
        }
        last_back.set(now);
        // The unlock sheet floats above the screens, so it closes first.
        if let Some(ui) = sheet.upgrade()
            && ui.get_social_sheet_open()
        {
            ui.set_social_sheet_open(false);
            return;
        }
        popped.pop();
    });

    NAVIGATION.with(|slot| *slot.borrow_mut() = Some(router.clone()));
    let weak = ui.as_weak();
    let commands = controller::run(platform.clone(), move |view| {
        weak.upgrade_in_event_loop(move |ui| {
            render(&ui, view);
            with_router(|router| leave_stale_screen(&ui, router));
        })
        .is_ok()
    });
    macro_rules! handler {
        ($f:ident,$command:expr) => {{
            let tx = commands.clone();
            ui.$f(move || {
                let _ = tx.send($command);
            });
        }};
    }
    handler!(on_sign_in, Command::SignIn);
    handler!(on_stop_social, Command::SocialOff);
    handler!(on_register_home, Command::Home);
    handler!(on_retry_shizuku, Command::RetryShizuku);
    handler!(on_install_extension, Command::InstallExtension);
    handler!(on_check_host_hook, Command::CheckHostHook);
    handler!(on_report_missing_host_file, Command::ReportMissingHostFile);
    #[cfg(not(target_os = "android"))]
    ui.on_copy_host_hook_line({
        let weak = ui.as_weak();
        move || {
            let Some(ui) = weak.upgrade() else {
                return;
            };
            let line = ui.get_host_hook_line().to_string();
            if line.is_empty() {
                return;
            }
            let copied = i_slint_backend_selector::with_platform(|platform| {
                platform.set_clipboard_text(&line, slint::platform::Clipboard::default());
                Ok(())
            })
            .is_ok();
            if !copied {
                eprintln!("[outerlock] host-hook: 클립보드에 넣지 못했다");
            }
        }
    });
    let tx = commands.clone();
    let weak = ui.as_weak();
    ui.on_close_window(move || {
        if let Some(ui) = weak.upgrade() {
            ui.set_open_active(false);
        }
        let _ = tx.send(Command::LockNow);
    });
    let tx = commands.clone();
    ui.on_open_social(move |minutes| {
        let _ = tx.send(Command::Social(minutes.to_string()));
    });
    let tx = commands.clone();
    ui.on_toggle_target(move |package| {
        let _ = tx.send(Command::ToggleTarget(package.to_string()));
    });
    ui.on_open_emergency(move |minutes| {
        let _ = commands.send(Command::Emergency(minutes.to_string()));
    });
    // A click on the tray icon shows or hides this window; the icon carries the
    // lock state, so the window can stay closed.
    #[cfg(not(target_os = "android"))]
    let shown = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(true));
    // Closing the window hides it. The lock keeps running, so the process must
    // outlive the window and the tray brings it back.
    #[cfg(not(target_os = "android"))]
    ui.window().on_close_requested({
        let shown = std::sync::Arc::clone(&shown);
        move || {
            shown.store(false, std::sync::atomic::Ordering::Relaxed);
            slint::CloseRequestResponse::HideWindow
        }
    });
    #[cfg(not(target_os = "android"))]
    crate::desktop::tray::start({
        let ui = ui.as_weak();
        let shown = std::sync::Arc::clone(&shown);
        move || {
            let ui = ui.clone();
            let shown = std::sync::Arc::clone(&shown);
            let next = !shown.load(std::sync::atomic::Ordering::Relaxed);
            shown.store(next, std::sync::atomic::Ordering::Relaxed);
            let _ = slint::invoke_from_event_loop(move || {
                if let Some(ui) = ui.upgrade() {
                    if next {
                        let _ = ui.show();
                    } else {
                        let _ = ui.hide();
                    }
                }
            });
        }
    });
    ui.show()?;
    // The router owns the back key; it needs the focus to receive it.
    ui.invoke_take_focus();
    slint::invoke_from_event_loop(move || platform.signal_runtime_ready())
        .map_err(|_| slint::PlatformError::from("Outerlock UI did not start"))?;
    // A closed window is not a quit: only an explicit quit ends the loop, so the
    // lock keeps running while the window is hidden.
    #[cfg(not(target_os = "android"))]
    let result = slint::run_event_loop_until_quit();
    #[cfg(target_os = "android")]
    let result = ui.run();
    result
}

#[cfg(not(target_os = "android"))]
pub fn desktop_main() -> Result<(), Box<dyn std::error::Error>> {
    if let Some(url) = std::env::args_os().nth(1) {
        let url = url
            .into_string()
            .map_err(|_| std::io::Error::from(std::io::ErrorKind::InvalidInput))?;
        return desktop::auth::deliver(&url)
            .map_err(|_| std::io::Error::other("No active Outerlock sign-in request").into());
    }
    window(Arc::new(platform::desktop::Desktop::default()))?;
    Ok(())
}
