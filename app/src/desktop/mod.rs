//! 데스크톱(리눅스·Flatpak) 플랫폼 코드. `target_os != "android"`에서만 컴파일된다.
pub mod auth;
pub mod hosthook;
pub mod hosthook_portal;
pub mod hosthook_store;
pub mod network;
pub mod portal;
pub mod reap;
pub mod tray;
