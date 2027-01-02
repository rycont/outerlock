//! 마지막으로 확인한 호스트 설정 문서의 id. 다음 실행에서 피커를 다시 열지 않고
//! 같은 문서를 재확인하는 데만 쓴다. 문서 id는 불투명한 한 조각이라 그대로 보관한다.

use std::{
    fs,
    io::Write,
    os::unix::fs::{OpenOptionsExt, PermissionsExt},
    path::PathBuf,
};

const FILE: &str = "host-hook-check";

fn path() -> Option<PathBuf> {
    crate::desktop::network::data_directory().map(|directory| directory.join(FILE))
}

/// 확인에 성공한 문서 id를 기억한다. 실패해도 확인 결과에는 영향이 없다.
pub fn remember(id: &str) {
    if !crate::desktop::hosthook::valid_document_id(id) {
        return;
    }
    let Some(path) = path() else {
        return;
    };
    let Some(directory) = path.parent() else {
        return;
    };
    let _ = fs::create_dir_all(directory);
    let _ = fs::set_permissions(directory, fs::Permissions::from_mode(0o700));
    let temporary = path.with_extension("tmp");
    let written = fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(&temporary)
        .and_then(|mut file| {
            file.write_all(id.as_bytes())?;
            file.sync_all()
        });
    if written.is_ok() {
        let _ = fs::rename(&temporary, &path);
    }
}

/// 기억한 id. 없거나 모양이 틀리면 None.
pub fn remembered() -> Option<String> {
    let text = fs::read_to_string(path()?).ok()?;
    let id = text.trim();
    crate::desktop::hosthook::valid_document_id(id).then(|| id.to_string())
}

/// 더 이상 유효하지 않은 기억을 지운다.
pub fn forget() {
    if let Some(path) = path() {
        let _ = fs::remove_file(path);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_document_shaped_id_is_remembered() {
        // 경로가 없는 환경에서는 아무 일도 하지 않고, 모양 검사는 항상 먼저다.
        remember("a/b");
        assert_eq!(remembered(), None);
    }
}
