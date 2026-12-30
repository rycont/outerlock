//! Shizuku UserService path: the shell process answers package questions and
//! applies suspensions through IPackageManager. There is no rish here.

pub mod service;

pub const APPLY_FAILED: &str = "적용 명령이 실패했어요";
pub const STORE_FAILED: &str = "스토어를 바꾸지 못했어요";
