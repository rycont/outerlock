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
///
/// 트레이 아이콘은 22px로 그려지므로 그 크기에서 모양이 먼저 읽혀야 한다.
/// 4배로 그린 뒤 평균을 내서 가장자리를 부드럽게 하고, 고리는 아이콘 폭의
/// 절반이 넘게 잡는다. 열쇠 구멍은 22px에서 뭉개져서 실루엣만 남기고,
/// 큰 pixmap(HiDPI)에서만 동그라미와 그 아래 홈으로 파낸다.
fn pixmap(locked: bool, size: i32) -> (i32, i32, Vec<u8>) {
    /// 가장자리를 부드럽게 하려고 몇 배로 그리는지.
    const SCALE: i32 = 4;
    let (red, green, blue) = if locked {
        (0xE0u8, 0x3Bu8, 0x3Bu8)
    } else {
        (0x2Eu8, 0xA0u8, 0x4Fu8)
    };
    let big = size * SCALE;
    let span = big as f32;
    let mut mask = vec![0.0f32; (big * big) as usize];
    let mut fill = |x: i32, y: i32, value: f32| {
        if (0..big).contains(&x) && (0..big).contains(&y) {
            mask[(y * big + x) as usize] = value;
        }
    };

    // 몸통: 아래쪽에 놓인 둥근 사각형.
    let (body_left, body_right) = (0.08 * span, 0.92 * span);
    let (body_top, body_bottom) = (0.46 * span, 0.95 * span);
    let corner = 0.13 * span;
    for y in 0..big {
        for x in 0..big {
            let (x, y) = (x as f32 + 0.5, y as f32 + 0.5);
            let dx = (body_left + corner - x).max(0.0).max(x - (body_right - corner));
            let dy = (body_top + corner - y).max(0.0).max(y - (body_bottom - corner));
            if dx * dx + dy * dy <= corner * corner {
                fill(x as i32, y as i32, 1.0);
            }
        }
    }

    // 고리: 몸통 위로 솟은 U자. 바깥 지름이 아이콘 폭의 0.64라 22px에서도 보인다.
    let (centre_x, centre_y) = (0.5 * span, 0.40 * span);
    let (outer, inner) = (0.32 * span, 0.20 * span);
    for y in 0..big {
        for x in 0..big {
            let dx = x as f32 + 0.5 - centre_x;
            let dy = y as f32 + 0.5 - centre_y;
            let distance = dx * dx + dy * dy;
            if (inner * inner..=outer * outer).contains(&distance) {
                fill(x, y, 1.0);
            }
        }
    }

    // 열쇠 구멍: 동그라미와 그 아래로 난 홈을 몸통에서 파낸다. 22px에서는
    // 지름 4px짜리 구멍이 뭉개져서 자물쇠로 안 읽히므로 큰 pixmap에만 넣는다.
    if size >= 32 {
        let (hole_x, hole_y) = (0.5 * span, 0.63 * span);
        let hole = 0.105 * span;
        let (slot_left, slot_right) = (0.461 * span, 0.539 * span);
        let slot_bottom = 0.84 * span;
        for y in 0..big {
            for x in 0..big {
                let dx = x as f32 + 0.5 - hole_x;
                let dy = y as f32 + 0.5 - hole_y;
                let in_circle = dx * dx + dy * dy <= hole * hole;
                let in_slot = (slot_left..=slot_right).contains(&(x as f32 + 0.5))
                    && (hole_y..=slot_bottom).contains(&(y as f32 + 0.5));
                if in_circle || in_slot {
                    fill(x, y, 0.0);
                }
            }
        }
    }

    // 4배로 그린 값을 평균 내 한 픽셀씩 줄인다.
    let mut data = vec![0u8; (size * size * 4) as usize];
    let area = (SCALE * SCALE) as f32;
    for y in 0..size {
        for x in 0..size {
            let mut sum = 0.0;
            for sy in 0..SCALE {
                for sx in 0..SCALE {
                    sum += mask[((y * SCALE + sy) * big + (x * SCALE + sx)) as usize];
                }
            }
            let alpha = (sum / area * 255.0).round() as u8;
            let at = ((y * size + x) * 4) as usize;
            data[at] = alpha;
            data[at + 1] = red;
            data[at + 2] = green;
            data[at + 3] = blue;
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
