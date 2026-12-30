// Offline UI fixture. No account, lock policy or platform actions are called.
slint::include_modules!();
fn main() -> Result<(), slint::PlatformError> {
    let args: Vec<_> = std::env::args().collect();
    let mode = args.get(1).map(String::as_str).unwrap_or("phone");
    let width = args.get(2).and_then(|v| v.parse().ok()).unwrap_or(470.);
    let height = args.get(3).and_then(|v| v.parse().ok()).unwrap_or(560.);
    let window = AppWindow::new()?;
    window
        .window()
        .set_size(slint::LogicalSize::new(width, height));
    window.set_phone(matches!(
        mode,
        "phone"
            | "registered"
            | "active"
            | "partial"
            | "locked-mode-off"
            | "emergency"
            | "connections-off"
            | "connections-on"
            | "setup-shizuku"
            | "login-phone-settings"
    ));
    window.set_has_home(matches!(
        mode,
        "registered"
            | "active"
            | "partial"
            | "locked-mode-off"
            | "emergency"
            | "connections-off"
            | "connections-on"
            | "setup-shizuku"
    ));
    window.set_preview_connection_rows(matches!(
        mode,
        "connections-off"
            | "connections-on"
            | "connections-desktop"
            | "login-desktop-settings"
            | "login-phone-settings"
    ));
    window.set_preview_shizuku_connected(mode == "connections-on");
    window.set_preview_home_setup(
        match mode {
            "setup-shizuku" => "shizuku",
            _ => "",
        }
        .into(),
    );
    window.on_valid_minutes(|s| outerlock::valid_unlock_minutes(s.as_str()));
    window.set_signed_in(!matches!(
        mode,
        "login" | "login-home-flow" | "login-desktop-settings" | "login-phone-settings"
    ));
    if !matches!(
        mode,
        "login" | "login-desktop-settings" | "login-phone-settings"
    ) {
        window.set_balance("1:14:07".into());
        window.set_social(!matches!(mode, "locked-mode-off" | "open-mode-off"));
        window.set_social_confirmed(true);
        window.set_social_can_open(!matches!(mode, "active" | "partial"));
        window.set_emergency_enabled(mode == "emergency");
    }
    if matches!(mode, "active" | "open-mode-off") {
        window.set_open_until("23분".into());
    }
    if mode == "partial" {
        window.set_open_until("13시 32분".into());
        window.set_open_targets(slint::ModelRc::new(slint::VecModel::from(vec![
            TargetRow {
                name: "리더".into(),
                kind: TargetKind::Android,
            },
            TargetRow {
                name: "example.com".into(),
                kind: TargetKind::Dns,
            },
            TargetRow {
                name: "example.org/news".into(),
                kind: TargetKind::Url,
            },
        ])));
    }
    if matches!(mode, "active" | "partial" | "open-mode-off") {
        window.set_open_active(true);
        let weak = window.as_weak();
        window.on_close_window(move || {
            if let Some(ui) = weak.upgrade() {
                ui.set_open_until("".into());
                ui.set_open_active(false);
                ui.set_social_can_open(true);
            }
        });
    }
    let weak = window.as_weak();
    let simulate_login = mode == "login-home-flow";
    window.on_sign_in(move || {
        println!("fixture: start passkey login");
        if simulate_login && let Some(ui) = weak.upgrade() {
            ui.set_signed_in(true);
        }
    });
    window.on_preview_open_extension(|| println!("fixture: open desktop extension install link"));
    window.on_register_home(|| println!("fixture: register current Android location"));
    window.on_open_social(|minutes| println!("fixture social minutes: {minutes}"));
    window.on_open_emergency(|minutes| println!("fixture emergency minutes: {minutes}"));
    window.run()
}
