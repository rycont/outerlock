//! StatusNotifierItem 트레이. 창이 없어도 잠금 상태를 보여 주고, 클릭을 앱에 전달한다.
//!
//! D-Bus 세션이 없거나 감시자(Plasma의 StatusNotifierWatcher)가 없으면 조용히
//! 비활성으로 남는다. 트레이는 편의 기능이라 없다고 앱이 멈추면 안 된다.

use std::{
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    thread,
};

use zbus::{Connection, interface};

/// 트레이 아이콘 크기(픽셀). SNI는 정사각 pixmap 목록을 받는다.
const ICON: i32 = 22;
const PATH: &str = "/StatusNotifierItem";
const INTERFACE: &str = "org.kde.StatusNotifierItem";

/// 잠금이면 빨간 자물쇠, 열려 있으면 초록 자물쇠. ARGB32(네트워크 바이트 순서).
fn pixmap(locked: bool) -> (i32, i32, Vec<u8>) {
    let (r, g, b) = if locked {
        (0xE0, 0x3B, 0x3B)
    } else {
        (0x2E, 0xA0, 0x4F)
    };
    let mut data = vec![0u8; (ICON * ICON * 4) as usize];
    let mut put = |x: i32, y: i32, alpha: u8| {
        if !(0..ICON).contains(&x) || !(0..ICON).contains(&y) {
            return;
        }
        let at = ((y * ICON + x) * 4) as usize;
        data[at] = alpha;
        data[at + 1] = r;
        data[at + 2] = g;
        data[at + 3] = b;
    };
    // 몸통: 아래쪽 2/3의 둥근 사각형.
    for y in 9..20 {
        for x in 4..18 {
            let corner = !(11..=17).contains(&y) && !(6..=15).contains(&x);
            if !corner {
                put(x, y, 0xFF);
            }
        }
    }
    // 고리: 몸통 위로 솟은 반원 테두리.
    for y in 2..10 {
        for x in 3..19 {
            let dx = (x as f32) - 10.5;
            let dy = (y as f32) - 9.0;
            let distance = (dx * dx + dy * dy).sqrt();
            if (4.5..6.5).contains(&distance) && dy < 0.0 {
                put(x, y, 0xFF);
            }
        }
    }
    // 열쇠 구멍.
    for y in 12..17 {
        for x in 9..12 {
            put(x, y, 0x00);
        }
    }
    (ICON, ICON, data)
}

/// 앱 어디서나 아이콘을 갱신할 수 있게 두는 유일한 손잡이.
static TRAY: std::sync::OnceLock<std::sync::Mutex<Option<Tray>>> = std::sync::OnceLock::new();

/// 트레이를 시작한다. 이미 있으면 아무것도 하지 않는다.
pub fn start(on_activate: impl Fn() + Send + Sync + 'static) {
    let slot = TRAY.get_or_init(|| std::sync::Mutex::new(None));
    let Ok(mut guard) = slot.lock() else {
        return;
    };
    if guard.is_none() {
        *guard = Tray::start(on_activate);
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
    #[zbus(property)]
    fn icon_pixmap(&self) -> Vec<(i32, i32, Vec<u8>)> {
        vec![pixmap(self.locked.load(Ordering::Relaxed))]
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
        (self.activate)();
    }
    fn secondary_activate(&self, _x: i32, _y: i32) {}
    fn context_menu(&self, _x: i32, _y: i32) {}
    fn scroll(&self, _delta: i32, _orientation: &str) {}
}

/// 살아 있는 트레이. `set_locked`로 아이콘을 바꾸고, `Drop`되면 사라진다.
pub struct Tray {
    locked: Arc<AtomicBool>,
    connection: Connection,
}

impl Tray {
    /// 감시자에게 자신을 등록하고 클릭을 `on_activate`로 넘긴다. 세션이 없거나
    /// 감시자가 없으면 `None`이고 앱은 트레이 없이 계속 돈다.
    pub fn start(on_activate: impl Fn() + Send + Sync + 'static) -> Option<Self> {
        let locked = Arc::new(AtomicBool::new(true));
        let (ready_sender, ready_receiver) = std::sync::mpsc::channel::<Option<Connection>>();
        let state = Arc::clone(&locked);
        let activate: Arc<dyn Fn() + Send + Sync> = Arc::new(on_activate);
        thread::Builder::new()
            .name("outerlock-tray".into())
            .spawn(move || {
                async_io::block_on(async move {
                    let Ok(connection) = Connection::session().await else {
                        let _ = ready_sender.send(None);
                        return;
                    };
                    let item = Item {
                        locked: state,
                        activate,
                    };
                    if connection
                        .object_server()
                        .at(PATH, item)
                        .await
                        .is_err()
                    {
                        let _ = ready_sender.send(None);
                        return;
                    }
                    let service =
                        format!("org.kde.StatusNotifierItem-{}-1", std::process::id());
                    if connection.request_name(service.as_str()).await.is_err() {
                        let _ = ready_sender.send(None);
                        return;
                    }
                    let Ok(watcher) = zbus::Proxy::new(
                        &connection,
                        "org.kde.StatusNotifierWatcher",
                        "/StatusNotifierWatcher",
                        "org.kde.StatusNotifierWatcher",
                    )
                    .await
                    else {
                        let _ = ready_sender.send(None);
                        return;
                    };
                    if watcher
                        .call_method("RegisterStatusNotifierItem", &(service.as_str(),))
                        .await
                        .is_err()
                    {
                        let _ = ready_sender.send(None);
                        return;
                    }
                    let _ = ready_sender.send(Some(connection));
                    // The object server answers from this executor, so it has to
                    // stay alive for as long as the tray does.
                    std::future::pending::<()>().await;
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
    }
}
