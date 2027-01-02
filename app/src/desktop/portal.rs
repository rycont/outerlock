//! 데스크톱 알림. Flatpak 안에는 `notify-send`가 없어서 실행 파일을 부르면
//! 아무 일도 일어나지 않는다. 그래서 포털의 Notification 인터페이스로 보내고,
//! 포털이 없는 환경(샌드박스 밖)에서만 `notify-send`로 넘어간다.

use std::collections::HashMap;

use zbus::{Connection, Proxy, Variant};

const PORTAL: &str = "org.freedesktop.portal.Desktop";
const PATH: &str = "/org/freedesktop/portal/desktop";
const INTERFACE: &str = "org.freedesktop.portal.Notification";

fn log(message: &str) {
    eprintln!("[outerlock] notify: {message}");
}

/// 알림을 띄운다. 부른 쪽을 막지 않도록 스스로 스레드에서 보낸다.
pub fn notify(title: &str, body: &str) {
    let title = title.to_string();
    let body = body.to_string();
    let _ = std::thread::Builder::new()
        .name("outerlock-notify".into())
        .spawn(move || {
            if send(&title, &body) {
                return;
            }
            let _ = fallback(&title, &body);
        });
}

/// 알림을 보내고 결과를 기다린다. 알림이 실제로 전달된 뒤에만 시작해야 하는
/// 흐름(재잠금 정리 타이머)이 쓴다.
pub fn notify_blocking(title: &str, body: &str) -> bool {
    if send(title, body) {
        return true;
    }
    fallback(title, body)
}

/// 포털로 보낸다. 포털이 없거나 거절하면 false.
fn send(title: &str, body: &str) -> bool {
    async_io::block_on(async {
        let connection = Connection::session().await.ok()?;
        let proxy = Proxy::new(&connection, PORTAL, PATH, INTERFACE).await.ok()?;
        let mut notification: HashMap<&str, Variant<'_>> = HashMap::new();
        notification.insert("title", Variant::from(title));
        notification.insert("body", Variant::from(body));
        // id는 같은 알림을 갱신할 때 쓰는 이름이다. 우리는 알림마다 새로 띄운다.
        let id = format!("outerlock-{}", std::process::id());
        proxy
            .call_method("AddNotification", &(id.as_str(), notification))
            .await
            .ok()
            .map(|_| ())
    })
    .is_some()
}

/// 샌드박스 밖에서만 쓰는 길. 실행 파일이 없으면 조용히 넘어간다.
/// 띄웠으면 true(전달까지 기다리지는 않는다).
fn fallback(title: &str, body: &str) -> bool {
    let Some(path) = std::env::var_os("PATH") else {
        log("no PATH and no portal");
        return false;
    };
    let Some(notify_send) = std::env::split_paths(&path)
        .map(|directory| directory.join("notify-send"))
        .find(|candidate| candidate.is_file())
    else {
        log("portal and notify-send both unavailable");
        return false;
    };
    std::process::Command::new(notify_send)
        .args([title, body])
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .is_ok()
}
