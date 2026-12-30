//! 데스크톱 릴리스 번호. Flatpak 메타데이터가 이 선언 하나만 읽는다.

/// 번호는 줄지 않는다. 데스크톱 채널은 이 번호로 게시된다.
pub const CLIENT_RELEASE_VERSION: u32 = 79;

#[cfg(test)]
mod tests {
    use super::CLIENT_RELEASE_VERSION;

    #[test]
    fn the_desktop_release_number_continues_the_shared_channel() {
        // The previous desktop release was 78; the channel only moves forward.
        let previous_desktop_release: u32 = 78;
        assert!(std::hint::black_box(CLIENT_RELEASE_VERSION) > previous_desktop_release);
    }
}
