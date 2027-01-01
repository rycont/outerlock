//! StatusNotifierItem 트레이. 창이 없어도 잠금 상태를 보여 주고, 클릭을 앱에 전달한다.
//!
//! Flatpak 안에서는 자기 이름만 소유할 수 있어서 버스 이름이 다르다. 등록이
//! 실패해도 앱은 그대로 돌아야 하므로, 어느 단계에서 막혔는지는 stderr에 남긴다.

use std::{
    path::Path,
    sync::{
        Arc, Mutex, OnceLock,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::Duration,
};

use zbus::{Connection, Proxy, interface};

/// 트레이 아이콘 크기(픽셀). SNI는 정사각 pixmap 목록을 받는다.
const ICON: i32 = 22;
const PATH: &str = "/StatusNotifierItem";
const INTERFACE: &str = "org.kde.StatusNotifierItem";
const WATCHER: &str = "org.kde.StatusNotifierWatcher";
const WATCHER_PATH: &str = "/StatusNotifierWatcher";
/// Plasma가 재시작하면 watcher의 소유자가 바뀌고 등록이 사라진다. 집행과는
/// 무관한 편의 기능이라 느리게(2분) 확인하고 조용히 다시 등록한다.
const RECHECK: Duration = Duration::from_secs(120);

/// `(s a(iiay) ss)`: 아이콘, pixmap 목록, 제목, 본문.
type ToolTip = (String, Vec<(i32, i32, Vec<u8>)>, String, String);

fn log(message: &str) {
    eprintln!("[outerlock] tray: {message}");
}

/// Flatpak 안에서는 `--own-name` 없이도 앱 id 아래 이름을 소유할 수 있다.
fn flatpak() -> bool {
    Path::new("/.flatpak-info").exists()
}

fn service_name() -> String {
    if flatpak() {
        "dev.rycont.Outerlock.Tray".to_string()
    } else {
        format!("org.kde.StatusNotifierItem-outerlock-{}-1", std::process::id())
    }
}

/// 잠금이면 빨간 자물쇠, 열려 있으면 초록 자물쇠. ARGB32(네트워크 바이트 순서).
fn pixmap(locked: bool, size: i32) -> (i32, i32, Vec<u8>) {
    let (r, g, b) = if locked {
        (0xE0, 0x3B, 0x3B)
    } else {
        (0x2E, 0xA0, 0x4F)
    };
    let mut data = vec![0u8; (size * size * 4) as usize];
    let mut put = |x: i32, y: i32, alpha: u8| {
        if !(0..size).contains(&x) || !(0..size).contains(&y) {
            return;
        }
        let at = ((y * size + x) * 4) as usize;
        data[at] = alpha;
        data[at + 1] = r;
        data[at + 2] = g;
        data[at + 3] = b;
    };
    let body = (size as f32 * 0.18) as i32..(size as f32 * 0.9) as i32;
    let wide = (size as f32 * 0.18) as i32..(size as f32 * 0.82) as i32;
    let ring_y = (size as f32 * 0.09) as i32..(size as f32 * 0.45) as i32;
    let centre = (size as f32 - 1.0) / 2.0;
    // 몸통: 아래쪽 2/3의 둥근 사각형.
    for y in body.clone() {
        for x in wide.clone() {
            let corner = (y < body.start + 2 || y > body.end - 2)
                && (x < wide.start + 2 || x > wide.end - 2);
            if !corner {
                put(x, y, 0xFF);
            }
        }
    }
    // 고리: 몸통 위로 솟은 반원 테두리.
    for y in ring_y {
        for x in wide.clone() {
            let dx = x as f32 - centre;
            let dy = y as f32 - (size as f32 * 0.42);
            let distance = (dx * dx + dy * dy).sqrt();
            let width = size as f32 * 0.07;
            let radius = size as f32 * 0.25;
            if (radius - width..radius + width).contains(&distance) && dy < 0.0 {
                put(x, y, 0xFF);
            }
        }
    }
    // 열쇠 구멍.
    let hole_x = (size as f32 * 0.42) as i32..(size as f32 * 0.58) as i32;
    for y in (size as f32 * 0.55) as i32..(size as f32 * 0.78) as i32 {
        for x in hole_x.clone() {
            put(x, y, 0x00);
        }
    }
    (size, size, data)
}

struct Item {
    locked: Arc<AtomicBool>,
    activate: Arc<dyn Fn() + Send + Sync>,
}

#[interface(name = "org.kde.StatusNotifierItem")]
impl Item {
    #[zbus(property)]
    fn category(&self) -> &str {
        "ApplicationStatus"
    }
    #[zbus(property)]
    fn id(&self) -> &str {
        "outerlock"
    }
    #[zbus(property)]
    fn title(&self) -> &str {
        "Outerlock"
    }
    #[zbus(property)]
    fn status(&self) -> &str {
        "Active"
    }
    /// 창 id를 모르는 Wayland 세션에서는 0이다.
    #[zbus(property)]
    fn window_id(&self) -> u32 {
        0
    }
    /// 아이콘은 이름이 아니라 pixmap으로 준다(테마에 자물쇠가 없으므로).
    #[zbus(property)]
    fn icon_name(&self) -> &str {
        ""
    }
    #[zbus(property)]
    fn icon_pixmap(&self) -> Vec<(i32, i32, Vec<u8>)> {
        let locked = self.locked.load(Ordering::Relaxed);
        vec![pixmap(locked, 48), pixmap(locked, ICON)]
    }
    #[zbus(property)]
    fn tool_tip(&self) -> ToolTip {
        let locked = self.locked.load(Ordering::Relaxed);
        let title = if locked { "잠금" } else { "열림" };
        (String::new(), Vec::new(), title.to_string(), String::new())
    }
    #[zbus(property)]
    fn item_is_menu(&self) -> bool {
        false
    }
    /// 메뉴가 없다는 뜻으로 빈 경로를 준다. Plasma는 이때 좌클릭만 쓴다.
    #[zbus(property)]
    fn menu(&self) -> zbus::OwnedObjectPath {
        zbus::OwnedObjectPath::try_from("/NO_DBUSMENU").expect("static path")
    }
    fn activate(&self, _x: i32, _y: i32) {
        log("clicked");
        (self.activate)();
    }
    fn secondary_activate(&self, _x: i32, _y: i32) {
        (self.activate)();
    }
    fn context_menu(&self, _x: i32, _y: i32) {
        (self.activate)();
    }
    fn scroll(&self, _delta: i32, _orientation: &str) {}
}

/// 앱 어디서나 아이콘을 갱신할 수 있게 두는 유일한 손잡이.
static TRAY: OnceLock<Mutex<Option<Tray>>> = OnceLock::new();

/// 트레이를 시작한다. 이미 있으면 아무것도 하지 않는다.
pub fn start(on_activate: impl Fn() + Send + Sync + 'static) {
    let slot = TRAY.get_or_init(|| Mutex::new(None));
    let Ok(mut guard) = slot.lock() else {
        log("handle is poisoned; no tray");
        return;
    };
    if guard.is_none() {
        *guard = Tray::start(on_activate);
        if guard.is_none() {
            log("not running");
        }
    }
}

/// 잠금 상태를 아이콘에 반영한다. 트레이가 없으면 조용히 넘어간다.
pub fn set_locked(locked: bool) {
    let Some(slot) = TRAY.get() else {
        return;
    };
    let Ok(guard) = slot.lock() else {
        return;
    };
    if let Some(tray) = guard.as_ref() {
        tray.set_locked(locked);
    }
}

/// 살아 있는 트레이. `set_locked`로 아이콘을 바꾼다.
pub struct Tray {
    locked: Arc<AtomicBool>,
    connection: Connection,
}

impl Tray {
    /// 감시자에게 자신을 등록하고 클릭을 `on_activate`로 넘긴다. 어느 단계에서
    /// 멈췄는지 stderr에 남기고 `None`이면 앱은 트레이 없이 계속 돈다.
    pub fn start(on_activate: impl Fn() + Send + Sync + 'static) -> Option<Self> {
        let locked = Arc::new(AtomicBool::new(true));
        let (ready_sender, ready_receiver) = std::sync::mpsc::channel::<Option<Connection>>();
        let state = Arc::clone(&locked);
        let activate: Arc<dyn Fn() + Send + Sync> = Arc::new(on_activate);
        thread::Builder::new()
            .name("outerlock-tray".into())
            .spawn(move || {
                async_io::block_on(async move {
                    let connection = match Connection::session().await {
                        Ok(connection) => connection,
                        Err(error) => {
                            log(&format!("no session bus: {error}"));
                            let _ = ready_sender.send(None);
                            return;
                        }
                    };
                    log("session bus connected");
                    let item = Item {
                        locked: state,
                        activate,
                    };
                    if let Err(error) = connection.object_server().at(PATH, item).await {
                        log(&format!("object at {PATH} failed: {error}"));
                        let _ = ready_sender.send(None);
                        return;
                    }
                    let service = service_name();
                    if let Err(error) = connection.request_name(service.as_str()).await {
                        log(&format!("owning {service} failed: {error}"));
                        let _ = ready_sender.send(None);
                        return;
                    }
                    log(&format!("owning {service}"));
                    match register(&connection, &service).await {
                        Ok(()) => log(&format!("registered as {service}")),
                        Err(error) => {
                            log(&format!("registering with the watcher failed: {error}"));
                            let _ = ready_sender.send(None);
                            return;
                        }
                    }
                    let _ = ready_sender.send(Some(connection.clone()));
                    // The object server answers from this executor, so it has to
                    // stay alive for as long as the tray does.
                    loop {
                        async_io::Timer::after(RECHECK).await;
                        if watcher_restarted(&connection).await {
                            log("the watcher changed owner; registering again");
                            match register(&connection, &service).await {
                                Ok(()) => log("registered again"),
                                Err(error) => log(&format!("re-registering failed: {error}")),
                            }
                        }
                    }
                })
            })
            .ok()?;
        let connection = ready_receiver.recv().ok()??;
        Some(Self { locked, connection })
    }

    /// 잠금 상태가 바뀌면 아이콘을 다시 그리라고 알린다.
    pub fn set_locked(&self, locked: bool) {
        if self.locked.swap(locked, Ordering::Relaxed) == locked {
            return;
        }
        let _ = async_io::block_on(self.connection.emit_signal(
            None::<&str>,
            PATH,
            INTERFACE,
            "NewIcon",
            &(),
        ));
        let _ = async_io::block_on(self.connection.emit_signal(
            None::<&str>,
            PATH,
            INTERFACE,
            "NewToolTip",
            &(),
        ));
    }
}

async fn register(connection: &Connection, service: &str) -> zbus::Result<()> {
    let watcher = Proxy::new(connection, WATCHER, WATCHER_PATH, WATCHER).await?;
    watcher
        .call_method("RegisterStatusNotifierItem", &(service,))
        .await?;
    Ok(())
}

async fn watcher_restarted(connection: &Connection) -> bool {
    static OWNER: OnceLock<Mutex<Option<String>>> = OnceLock::new();
    let slot = OWNER.get_or_init(|| Mutex::new(None));
    let Ok(bus) = Proxy::new(
        connection,
        "org.freedesktop.DBus",
        "/org/freedesktop/DBus",
        "org.freedesktop.DBus",
    )
    .await
    else {
        return false;
    };
    let reply = bus.call_method("GetNameOwner", &(WATCHER,)).await;
    let Ok(reply) = reply else {
        return false;
    };
    let Ok(owner) = reply.body().deserialize::<String>() else {
        return false;
    };
    let Ok(mut previous) = slot.lock() else {
        return false;
    };
    let changed = previous.as_deref().is_some_and(|last| last != owner);
    *previous = Some(owner);
    changed
}
