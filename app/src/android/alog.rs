//! One line of logcat for the release runtime. The shell build ships without a
//! logger crate, and a silent decision on the apply path is impossible to read
//! back from the phone afterwards.

/// Writes to logcat on Android and does nothing elsewhere.
#[allow(dead_code)]
pub fn note(args: std::fmt::Arguments<'_>) {
    #[cfg(target_os = "android")]
    {
        use std::ffi::{CString, c_char, c_int};
        #[link(name = "log")]
        unsafe extern "C" {
            fn __android_log_write(priority: c_int, tag: *const c_char, text: *const c_char) -> c_int;
        }
        if let Ok(text) = CString::new(args.to_string()) {
            unsafe { __android_log_write(4, c"OuterlockRuntime".as_ptr(), text.as_ptr()) };
        }
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = args;
    }
}

/// `alog!("apply: {} packages", n)` — see [`note`].
#[macro_export]
macro_rules! alog {
    ($($arg:tt)*) => { $crate::android::alog::note(format_args!($($arg)*)) };
}
