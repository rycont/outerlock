//! 호스트 훅 등록 확인의 포털 쪽. 앱은 호스트 파일을 직접 열 수 없으므로, 포털의
//! 파일 선택기로 `/etc/ld.so.preload`를 고르게 하고 문서 포털이 건네준 사본만 읽는다.
//!
//! 확인하는 것은 그 사본의 글자뿐이다. 라이브러리의 출처나 실제 로더 동작은 알 수 없다.

use std::{
    collections::HashMap,
    io::Read,
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    time::Duration,
};

use zbus::{
    Connection, MatchRule, MessageStream, Proxy,
    zvariant::{OwnedVariant, Variant},
};

use super::hosthook::{self, Verdict};

const PORTAL: &str = "org.freedesktop.portal.Desktop";
const PORTAL_PATH: &str = "/org/freedesktop/portal/desktop";
const REQUEST: &str = "org.freedesktop.portal.Request";
const DOCUMENTS: &str = "org.freedesktop.portal.Documents";
const DOCUMENTS_PATH: &str = "/org/freedesktop/portal/documents";
/// 파일 선택 응답을 기다리는 시간. 사람이 고르는 시간이라 넉넉히 둔다.
const RESPONSE_TIMEOUT: Duration = Duration::from_secs(300);
const NAME_TIMEOUT: Duration = Duration::from_secs(10);

fn log(message: &str) {
    eprintln!("[outerlock] host-hook: {message}");
}

/// 안내를 제공해도 되는 설치인지. Flatpak 기본 시스템 설치의 페이로드가 읽기 전용
/// 마운트에 있고, 매니페스트의 sha256이 실제 라이브러리와 같아야 한다.
pub fn guidance_available() -> bool {
    let info = match std::fs::read_to_string("/.flatpak-info") {
        Ok(text) => text,
        Err(_) => return false,
    };
    if !hosthook::default_system_layout(&info) {
        return false;
    }
    let Some(view) = uid_view() else {
        return false;
    };
    let package = Path::new("/app/share/outerlock/host-hook");
    for directory in [
        Path::new("/app"),
        Path::new("/app/share"),
        Path::new("/app/share/outerlock"),
        package,
    ] {
        if !packaged_owner_ok(&view, directory) {
            return false;
        }
    }
    let library = package.join("outerlockexec.so");
    let manifest = package.join("host-hook.json");
    if !packaged_owner_ok(&view, &library) || !packaged_owner_ok(&view, &manifest) {
        return false;
    }
    let (Ok(bytes), Ok(text)) = (std::fs::read(&library), std::fs::read_to_string(&manifest)) else {
        return false;
    };
    if bytes.len() < 64 || bytes.len() > 1_048_576 || text.len() > 4096 {
        return false;
    }
    let Ok(json) = serde_json::from_str::<serde_json::Value>(&text) else {
        return false;
    };
    let field = |key: &str| json.get(key).and_then(|value| value.as_str());
    if field("app_id") != Some("dev.rycont.Outerlock")
        || field("flatpak_arch") != Some("x86_64")
        || field("flatpak_branch") != Some("master")
        || field("artifact") != Some("outerlockexec.so")
        || field("elf_class") != Some("ELF64")
        || field("host_libc") != Some("glibc")
    {
        return false;
    }
    field("sha256") == Some(sha256(&bytes).as_str())
}

fn packaged_owner_ok(view: &hosthook::UidView, path: &Path) -> bool {
    let Ok(link) = std::fs::symlink_metadata(path) else {
        return false;
    };
    if !(link.is_dir() || link.is_file()) {
        return false;
    }
    let writable_by_others = link.mode() & 0o022 != 0;
    if writable_by_others {
        return false;
    }
    let read_only = std::fs::read_link("/proc/self/mounts")
        .ok()
        .and_then(|_| mount_options(path))
        .map(|options| options.split(',').any(|option| option == "ro"))
        .unwrap_or(false);
    view.permits_on_read_only_app_mount(link.uid() as u64, read_only)
}

fn mount_options(path: &Path) -> Option<String> {
    let mounts = std::fs::read_to_string("/proc/self/mounts").ok()?;
    let mut best: Option<(usize, String)> = None;
    for line in mounts.lines() {
        let mut parts = line.split_whitespace();
        let (_source, target, _fstype, options) = (parts.next()?, parts.next()?, parts.next()?, parts.next()?);
        let target = target.replace("\\040", " ");
        if !path.starts_with(&target) {
            continue;
        }
        let length = target.len();
        if best.as_ref().map(|(longest, _)| length >= *longest).unwrap_or(true) {
            best = Some((length, options.to_string()));
        }
    }
    best.map(|(_, options)| options)
}

fn uid_view() -> Option<hosthook::UidView> {
    let uid_map = std::fs::read_to_string("/proc/self/uid_map").ok()?;
    let overflow = std::fs::read_to_string("/proc/sys/kernel/overflowuid")
        .ok()?
        .trim()
        .parse::<u64>()
        .ok()?;
    let status = std::fs::read_to_string("/proc/self/status").ok()?;
    let own = status
        .lines()
        .find(|line| line.starts_with("Uid:"))?
        .split_whitespace()
        .nth(2)?
        .parse::<u64>()
        .ok()?;
    hosthook::UidView::parse(&uid_map, overflow, own)
}

fn sha256(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hasher
        .finalize()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// 파일 선택기를 열어 호스트 설정 파일을 골라 받고 판정한다. 고른 id는 `on_id`로
/// 넘겨 다음 실행에서 피커 없이 재확인할 수 있게 한다.
/// 세션 버스에 붙어 문서 프록시를 만든다. 진단용 실행 파일이 쓴다.
pub fn documents_proxy(connection: &Connection) -> Result<Proxy<'static>, String> {
    let owner = name_owner(connection, DOCUMENTS)?;
    async_io::block_on(Proxy::new(connection, owner, DOCUMENTS_PATH, DOCUMENTS))
        .map_err(|error| error.to_string())
}

/// 마운트 경로를 그대로 받아 문서 하나를 확인한다(진단용).
pub fn inspect_mount(mount: &str, id: &str) -> Verdict {
    let Ok(connection) = async_io::block_on(Connection::session()) else {
        return Verdict::Unverified;
    };
    let Ok(documents) = documents_proxy(&connection) else {
        return Verdict::Unverified;
    };
    inspect(&documents, mount, id)
}

pub fn readback(on_id: &dyn Fn(&str)) -> Verdict {
    match readback_inner(on_id) {
        // 파일을 읽으려 한 시도가 결과 없이 끝나면 "읽지 못했다"로 남긴다.
        Ok(verdict) => verdict.after_read_attempt(),
        Err(reason) => {
            log(&format!("확인 실패: {reason}"));
            Verdict::FileNotRead
        }
    }
}

fn readback_inner(on_id: &dyn Fn(&str)) -> Result<Verdict, String> {
    let connection = async_io::block_on(Connection::session()).map_err(|error| error.to_string())?;
    let documents_owner = name_owner(&connection, DOCUMENTS)?;
    let documents = async_io::block_on(Proxy::new(
        &connection,
        documents_owner.as_str(),
        DOCUMENTS_PATH,
        DOCUMENTS,
    ))
    .map_err(|error| error.to_string())?;
    let version: u32 = async_io::block_on(documents.get_property("version"))
        .map_err(|error| format!("documents version: {error}"))?;
    if version < 5 {
        return Ok(Verdict::Unverified);
    }
    let mount = mount_point(&documents)?;
    let portal_owner = name_owner(&connection, PORTAL)?;
    let chooser = async_io::block_on(Proxy::new(
        &connection,
        portal_owner.as_str(),
        PORTAL_PATH,
        "org.freedesktop.portal.FileChooser",
    ))
    .map_err(|error| error.to_string())?;

    let token = format!("outerlock_{}", uuid::Uuid::new_v4().simple());
    let unique = connection.unique_name().ok_or("no unique name")?.to_string();
    let request_path = format!(
        "{PORTAL_PATH}/request/{}/{}",
        unique.trim_start_matches(':').replace('.', "_"),
        token
    );
    let rule = MatchRule::builder()
        .msg_type(zbus::message::Type::Signal)
        .interface(REQUEST)
        .member("Response")
        .path(request_path.as_str())
        .build()
        .map_err(|error| error.to_string())?;
    let mut stream = async_io::block_on(MessageStream::for_match_rule(
        rule,
        &connection,
        std::num::NonZeroUsize::new(4),
    ))
    .map_err(|error| error.to_string())?;

    let mut options: HashMap<&str, Variant<'_>> = HashMap::new();
    options.insert("handle_token", Variant::from(token.as_str()));
    options.insert("multiple", Variant::from(false));
    options.insert("directory", Variant::from(false));
    options.insert("accept_label", Variant::from("내용만 확인"));
    options.insert("current_folder", Variant::from(b"/etc\0".to_vec()));
    async_io::block_on(chooser.call_method(
        "OpenFile",
        &("", "호스트의 로더 설정 파일 확인 (읽기 전용)", options),
    ))
    .map_err(|error| format!("open file: {error}"))?;

    let uri = async_io::block_on(async {
        let deadline = async_io::Timer::after(RESPONSE_TIMEOUT);
        futures_lite::future::or(
            async {
                use futures_lite::StreamExt;
                // 규칙이 이 요청 경로 하나로 좁혀져 있어 첫 메시지가 그 응답이다.
                let message = stream.next().await?.ok()?;
                let body = message.body();
                let (code, results): (u32, HashMap<String, OwnedVariant>) =
                    body.deserialize().ok()?;
                if code != 0 {
                    return Some(None);
                }
                let uris: Vec<String> = results
                    .get("uris")
                    .and_then(|value| value.try_clone().ok())
                    .and_then(|value| Vec::<String>::try_from(value).ok())?;
                Some(uris.into_iter().next())
            },
            async {
                deadline.await;
                None
            },
        )
        .await
    })
    .flatten();
    let Some(uri) = uri else {
        return Ok(Verdict::Cancelled);
    };
    let Some((selected_mount, id)) = hosthook::selection_from_uri(&uri, &mount) else {
        return Ok(Verdict::WrongFile);
    };
    if !is_portal_mount(&selected_mount) {
        return Ok(Verdict::Unverified);
    }
    on_id(&id);
    Ok(inspect(&documents, &selected_mount, &id))
}

/// 마지막으로 확인한 문서를 피커 없이 다시 읽는다. 문서가 사라졌으면 `Unverified`.
pub fn recheck(id: &str) -> Verdict {
    if !hosthook::valid_document_id(id) {
        return Verdict::Unverified;
    }
    let Ok(connection) = async_io::block_on(Connection::session()) else {
        return Verdict::Unverified;
    };
    let Ok(owner) = name_owner(&connection, DOCUMENTS) else {
        return Verdict::Unverified;
    };
    let Ok(documents) = async_io::block_on(Proxy::new(&connection, owner.as_str(), DOCUMENTS_PATH, DOCUMENTS)) else {
        return Verdict::Unverified;
    };
    let Ok(mount) = mount_point(&documents) else {
        return Verdict::Unverified;
    };
    if !is_portal_mount(&mount) {
        return Verdict::Unverified;
    }
    inspect(&documents, &mount, id)
}

/// 포털이 건네준 문서를 실제로 확인한다. `readback`이 마운트 검사를 통과한 뒤 부르는
/// 단계이며, 진단용 실행 파일도 같은 함수를 부른다.
pub fn inspect(documents: &Proxy<'_>, mount: &str, id: &str) -> Verdict {
    // 그 문서가 정말 호스트의 /etc/ld.so.preload인지 먼저 대조한다.
    let Ok(path) = host_path(documents, id) else {
        return Verdict::Unverified;
    };
    if path != hosthook::HOST_FILE {
        return Verdict::WrongFile;
    }
    let Ok(bytes) = read_document(mount, id) else {
        return Verdict::Unverified;
    };
    // 읽는 동안 문서가 바뀌지 않았는지 다시 확인한다.
    if host_path(documents, id).ok().as_deref() != Some(hosthook::HOST_FILE) {
        return Verdict::Unverified;
    }
    hosthook::contents(&bytes)
}

fn host_path(documents: &Proxy<'_>, id: &str) -> Result<String, String> {
    let ids = vec![id.to_string()];
    let paths: HashMap<String, Vec<u8>> = async_io::block_on(documents.call_method("GetHostPaths", &(ids,)))
        .map_err(|error| format!("host paths: {error}"))?
        .body()
        .deserialize()
        .map_err(|error| error.to_string())?;
    let raw = paths.get(id).ok_or("no host path")?;
    let end = raw.iter().position(|byte| *byte == 0).unwrap_or(raw.len());
    String::from_utf8(raw[..end].to_vec()).map_err(|error| error.to_string())
}

fn mount_point(documents: &Proxy<'_>) -> Result<String, String> {
    let raw: Vec<u8> = async_io::block_on(documents.call_method("GetMountPoint", &()))
        .map_err(|error| format!("mount point: {error}"))?
        .body()
        .deserialize()
        .map_err(|error| error.to_string())?;
    let end = raw.iter().position(|byte| *byte == 0).unwrap_or(raw.len());
    let path = String::from_utf8(raw[..end].to_vec()).map_err(|error| error.to_string())?;
    if !path.starts_with('/') {
        return Err("mount point is not absolute".into());
    }
    Ok(path)
}

/// 문서 포털이 붙인 fuse 마운트인지. 다른 파일시스템의 같은 이름은 받지 않는다.
fn is_portal_mount(mount: &str) -> bool {
    match std::fs::read_to_string("/proc/self/mounts") {
        Ok(mounts) => mount_is_portal(&mounts, mount),
        Err(_) => false,
    }
}

/// `/proc/self/mounts` 내용에서 그 경로가 `fuse.portal`인지 본다.
fn mount_is_portal(mounts: &str, mount: &str) -> bool {
    mounts.lines().any(|line| {
        let mut parts = line.split_whitespace();
        let (_source, target, fstype) = (parts.next(), parts.next(), parts.next());
        target == Some(mount) && fstype == Some("fuse.portal")
    })
}

fn read_document(mount: &str, id: &str) -> Result<Vec<u8>, String> {
    let path: PathBuf = Path::new(mount).join(id).join("ld.so.preload");
    let file = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW)
        .open(&path)
        .map_err(|error| format!("open document: {error}"))?;
    let before = file.metadata().map_err(|error| error.to_string())?;
    if !before.is_file() || before.size() > hosthook::MAX_BYTES as u64 {
        return Err("document is not a small regular file".into());
    }
    let mut bytes = Vec::new();
    (&file)
        .take(hosthook::MAX_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| error.to_string())?;
    let after = file.metadata().map_err(|error| error.to_string())?;
    if before.ino() != after.ino()
        || before.dev() != after.dev()
        || before.size() != after.size()
        || before.mtime() != after.mtime()
        || bytes.len() as u64 != after.size()
    {
        return Err("document changed while reading".into());
    }
    Ok(bytes)
}

fn name_owner(connection: &Connection, name: &str) -> Result<String, String> {
    let bus = async_io::block_on(Proxy::new(
        connection,
        "org.freedesktop.DBus",
        "/org/freedesktop/DBus",
        "org.freedesktop.DBus",
    ))
    .map_err(|error| error.to_string())?;
    let owned = async_io::block_on(async {
        futures_lite::future::or(
            async {
                bus.call_method("GetNameOwner", &(name,))
                    .await
                    .ok()
                    .and_then(|reply| reply.body().deserialize::<String>().ok())
            },
            async {
                async_io::Timer::after(NAME_TIMEOUT).await;
                None
            },
        )
        .await
    });
    if let Some(owner) = owned {
        return Ok(owner);
    }
    // 서비스가 아직 없으면 띄워 달라고 한 번만 부탁한다.
    let _ = async_io::block_on(bus.call_method("StartServiceByName", &(name, 0u32)));
    async_io::block_on(bus.call_method("GetNameOwner", &(name,)))
        .map_err(|error| format!("name owner: {error}"))?
        .body()
        .deserialize()
        .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_hash_of_the_packaged_manifest_is_comparable() {
        assert_eq!(sha256(b"abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    }

    #[test]
    fn a_mount_that_is_not_the_portal_is_not_accepted() {
        let mounts = "portal /run/user/1000/doc fuse.portal rw,nosuid 0 0\n\
                      tmpfs /run/user/1000 tmpfs rw 0 0\n";
        assert!(mount_is_portal(mounts, "/run/user/1000/doc"));
        assert!(!mount_is_portal(mounts, "/run/user/1000"));
        assert!(!mount_is_portal(mounts, "/run/user/1000/doc2"));
        assert!(!mount_is_portal(mounts, ""));
        // 이 컨테이너에는 문서 포털 마운트가 없다.
        assert!(!is_portal_mount("/run/user/0/doc"));
    }
}
