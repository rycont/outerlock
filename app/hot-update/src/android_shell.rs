//! The only Android unsafe layer: map the checked inode and forward the stable shell ABI.
use super::{
    Error, Feed, Store, Target, Trust, VerifiedArtifact,
    trust_from_spki,
};
use jni::{
    JNIEnv,
    objects::{JByteArray, JClass, JString, JValue},
    sys::{
        JNI_FALSE, JNI_TRUE, JNIEnv as RawEnv, jboolean, jbyteArray, jclass, jint, jobject, jstring,
    },
};
use std::{
    ffi::{CStr, c_char, c_int, c_void},
    path::Path,
    sync::{Mutex, OnceLock},
    time::{SystemTime, UNIX_EPOCH},
};
#[cfg(not(feature = "android-diagnostic"))]
const PACKAGE: &str = "dev.rycont.outerlock";
#[cfg(feature = "android-diagnostic")]
const PACKAGE: &str = "dev.rycont.outerlock.slint";
#[cfg(not(feature = "android-diagnostic"))]
const TARGET: Target = Target::AndroidArm64;
#[cfg(feature = "android-diagnostic")]
const TARGET: Target = Target::AndroidX86Diagnostic;
const ABI: u32 = 1;
const USE_LIBRARY_FD: u64 = 0x10;
const RTLD_NOW: c_int = 2;

#[repr(C)]
struct AndroidDlInfo {
    flags: u64,
    reserved_addr: *mut c_void,
    reserved_size: usize,
    relro_fd: c_int,
    library_fd: c_int,
    library_fd_offset: i64,
    library_namespace: *mut c_void,
}
#[link(name = "dl")]
unsafe extern "C" {
    fn android_dlopen_ext(
        name: *const c_char,
        flags: c_int,
        info: *const AndroidDlInfo,
    ) -> *mut c_void;
    fn dlsym(handle: *mut c_void, name: *const c_char) -> *mut c_void;
    #[cfg(target_os = "android")]
    fn dlerror() -> *const c_char;
}

#[cfg(target_os = "android")]
#[link(name = "log")]
unsafe extern "C" {
    fn __android_log_write(priority: c_int, tag: *const c_char, text: *const c_char) -> c_int;
}

#[cfg(target_os = "android")]
pub(crate) fn diagnostic_note(args: std::fmt::Arguments<'_>) {
    if let Ok(text) = std::ffi::CString::new(args.to_string()) {
        unsafe { __android_log_write(4, c"OuterlockBootstrap".as_ptr(), text.as_ptr()) };
    }
}

fn checked<T>(_phase: &'static str, result: Result<T, Error>) -> Result<T, Error> {
    #[cfg(target_os = "android")]
    match &result {
        Ok(_) => diagnostic_note(format_args!("{_phase}: ok")),
        Err(error) => diagnostic_note(format_args!("{_phase}: {error}")),
    }
    result
}

type NativeActivity = unsafe extern "C" fn(*mut c_void, *mut c_void, usize);
type Job = unsafe extern "system" fn(*mut RawEnv, jclass, jobject, jint) -> jboolean;
type Arrival = unsafe extern "system" fn(*mut RawEnv, jclass, jobject, jstring) -> jboolean;
type Passkey = unsafe extern "system" fn(*mut RawEnv, jclass, jstring, jstring, jboolean);
struct Loaded {
    activity: NativeActivity,
    job: Job,
    arrival: Arrival,
    passkey: Passkey,
    store: Store,
    trust: Trust,
}
static LIBRARY: OnceLock<Loaded> = OnceLock::new();
/// The digest of the artifact this process verified. The shell service gets it over
/// the binder, so the bytes it maps can be checked against what the app trusted.
static ACTIVE_SHA: Mutex<Option<String>> = Mutex::new(None);
/// Release number of the runtime this process loaded, so the screen can show it.
static ACTIVE_SEQUENCE: Mutex<Option<u64>> = Mutex::new(None);
// A process maps one version. Don't try a different payload in a process where a
// signed artifact has already been handed to the linker, even on loader failure.
static LOADER: Mutex<bool> = Mutex::new(false);

unsafe fn symbol<T: Copy>(handle: *mut c_void, name: &CStr) -> Result<T, Error> {
    let pointer = unsafe { dlsym(handle, name.as_ptr()) };
    if pointer.is_null() || size_of::<T>() != size_of::<*mut c_void>() {
        return Err(Error::BadArtifact);
    }
    // Each caller supplies the matching, fixed signature from ABI version 1.
    Ok(unsafe { std::mem::transmute_copy(&pointer) })
}

fn map(
    artifact: &VerifiedArtifact,
    store: Store,
    trust: Trust,
) -> Result<Loaded, Error> {
    let info = AndroidDlInfo {
        flags: USE_LIBRARY_FD,
        reserved_addr: std::ptr::null_mut(),
        reserved_size: 0,
        relro_fd: -1,
        library_fd: artifact.fd(),
        library_fd_offset: 0,
        library_namespace: std::ptr::null_mut(),
    };
    // Android opens the already verified read-only file descriptor, not a pathname.
    let handle = unsafe { android_dlopen_ext(c"libouterlock.so".as_ptr(), RTLD_NOW, &info) };
    if handle.is_null() {
        #[cfg(feature = "android-diagnostic")]
        unsafe {
            let reason = dlerror();
            if !reason.is_null() {
                diagnostic_note(format_args!(
                    "linker: {}",
                    CStr::from_ptr(reason).to_string_lossy()
                ));
            }
        }
        return Err(Error::BadArtifact);
    }
    let compat: unsafe extern "C" fn() -> u32 =
        unsafe { symbol(handle, c"outerlock_runtime_abi")? };
    if unsafe { compat() } != ABI {
        return Err(Error::WrongTarget);
    }
    unsafe {
        Ok(Loaded {
            activity: symbol(handle, c"ANativeActivity_onCreate")?,
            job: symbol(handle, c"Java_dev_rycont_outerlock_OuterlockJobs_runNative")?,
            arrival: symbol(handle, c"Java_dev_rycont_outerlock_HomeReceiver_runArrival")?,
            passkey: symbol(
                handle,
                c"Java_dev_rycont_outerlock_OuterlockActivity_nativePasskeyResult",
            )?,
            store,
            trust,
        })
    }
}
fn installed_trust(env: &JNIEnv<'_>, spki: &JByteArray<'_>) -> Result<Trust, Error> {
    let key = env
        .convert_byte_array(spki)
        .map_err(|_| Error::BadSignature)?;
    trust_from_spki(TARGET, PACKAGE, ABI, &key)
}
/// Download and verify a newer runtime. Returns whether one was staged.
fn stage(store: &Store, trusted: &Trust) -> Result<bool, Error> {
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|_| Error::Stale)?
        .as_secs();
    let feed = Feed::default();
    #[cfg(feature = "android-diagnostic")]
    diagnostic_note(format_args!("fetching {}", trusted.target.manifest_url()));
    let manifest = checked(
        "feed fetch / manifest verification",
        feed.fetch(trusted, now),
    )?;
    if checked("store active runtime", store.open_active(trusted))?
        .is_some_and(|active| active.sequence() >= manifest.sequence())
        || store.bad_sequence() == Some(manifest.sequence())
    {
        return Ok(false);
    }
    checked(
        "payload fetch / artifact verification",
        feed.stage(store, trusted, &manifest),
    )?;
    Ok(true)
}
fn startup(
    root: &Path,
    trust: Trust,
    allow_trial: bool,
    allow_network: bool,
    crashed_since: &mut dyn FnMut(u64) -> bool,
) -> Result<(), Error> {
    if LIBRARY.get().is_some() {
        return Ok(());
    }
    let mut mapped = LOADER.lock().map_err(|_| Error::BadArtifact)?;
    if LIBRARY.get().is_some() {
        return Ok(());
    }
    if *mapped {
        return Err(Error::BadArtifact);
    }
    let store = checked("store initialization", Store::new(root))?;
    // A release whose process crashed before the window ever came up is marked bad
    // here, and the release it replaced runs instead.
    if crashed_since(store.promoted_at_millis()) {
        checked("store rollback", store.demote(&trust))?;
    }
    if allow_trial
        && let Some(pending) = checked("store staged runtime", store.staged(&trust))?
    {
        checked("store promote", store.promote(&trust, &pending))?;
    }
    if allow_network
        && allow_trial
        && checked("store active runtime", store.open_active(&trust))?
            .is_none()
    {
        stage(&store, &trust)?;
        if let Some(pending) = checked("store staged runtime", store.staged(&trust))? {
            checked("store promote", store.promote(&trust, &pending))?;
        }
    }
    let mut artifact =
        checked("store active runtime", store.open_active(&trust))?.ok_or(Error::BadArtifact)?;
    note_running(&artifact);
    let loaded = match checked("native load / ABI exports", map(&artifact, store.clone(), trust.clone())) {
        Ok(loaded) => loaded,
        Err(error) => {
            // The file cannot load here at all, which is the same proof a crash
            // gives: mark this release bad and run the one it replaced.
            if !checked("store rollback", store.demote(&trust))? {
                return Err(error);
            }
            artifact = checked("store active runtime", store.open_active(&trust))?
                .ok_or(Error::BadArtifact)?;
            note_running(&artifact);
            checked(
                "native load / ABI exports",
                map(&artifact, store.clone(), trust),
            )?
        }
    };
    *mapped = true;
    LIBRARY.set(loaded).map_err(|_| Error::BadArtifact)
}

/// The release this process loaded, for the screen and the shell service.
fn note_running(artifact: &VerifiedArtifact) {
    diagnostic_note(format_args!("runtime: sequence {}", artifact.sequence()));
    if let Ok(mut slot) = ACTIVE_SHA.lock() {
        *slot = Some(artifact.sha256().to_owned());
    }
    if let Ok(mut slot) = ACTIVE_SEQUENCE.lock() {
        *slot = Some(artifact.sequence());
    }
}

/// The digest of the runtime this process verified, for the shell service to check.
/// The release number of the runtime this process loaded, for the screen.
#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_rycont_outerlock_RuntimeBootstrap_activeRuntimeSequence(
    _env: JNIEnv<'_>,
    _class: JClass<'_>,
) -> jint {
    ACTIVE_SEQUENCE
        .lock()
        .ok()
        .and_then(|slot| *slot)
        .map(|sequence| sequence as jint)
        .unwrap_or(-1)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_rycont_outerlock_RuntimeBootstrap_activeRuntimeSha256(
    env: JNIEnv<'_>,
    _class: JClass<'_>,
) -> jstring {
    let text = ACTIVE_SHA
        .lock()
        .ok()
        .and_then(|slot| slot.clone())
        .unwrap_or_default();
    env.new_string(text)
        .map(|value| value.into_raw())
        .unwrap_or(std::ptr::null_mut())
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_rycont_outerlock_RuntimeBootstrap_prepareNative(
    mut env: JNIEnv<'_>,
    class: JClass<'_>,
    root: JString<'_>,
    package: JString<'_>,
    spki: JByteArray<'_>,
    mode: jint,
) -> jboolean {
    #[cfg(feature = "android-diagnostic")]
    diagnostic_note(format_args!("prepareNative mode={mode}"));
    let result = (|| {
        let package: String = env
            .get_string(&package)
            .map_err(|_| Error::WrongTarget)?
            .into();
        if package != PACKAGE {
            return Err(Error::WrongTarget);
        }
        let root: String = env
            .get_string(&root)
            .map_err(|_| Error::BadArtifact)?
            .into();
        let root = Path::new(&root);
        let trust = checked(
            "APK signing certificate trust",
            installed_trust(&env, &spki),
        )?;
        // Whether the release that was running when this process last died crashed
        // before it ever showed a window. API 30 and up answer from the system's own
        // exit records; below that there is no such record and nothing is marked bad.
        let mut crashed_since = |since: u64| {
            env.call_static_method(
                &class,
                "lastExitWasCrash",
                "(J)Z",
                &[JValue::Long(since as i64)],
            )
            .ok()
            .and_then(|value| value.z().ok())
            .unwrap_or(false)
        };
        match mode {
            // Background work runs the active runtime and never uses the network.
            0 => startup(root, trust, false, false, &mut crashed_since),
            // Nothing to run yet: the launcher may download one before the window opens.
            1 => startup(root, trust, true, true, &mut crashed_since),
            // A normal launch adopts a runtime staged by an earlier check, offline.
            3 => startup(root, trust, true, false, &mut crashed_since),
            _ => Err(Error::BadArtifact),
        }
    })();
    if checked("prepareNative result", result).is_ok() {
        JNI_TRUE
    } else {
        JNI_FALSE
    }
}

/// Background update check. The decision to restart lives here, not in the shell:
/// 0 is up to date, 1 restart now, 2 staged for the next launch, negative is an error.
#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_rycont_outerlock_RuntimeBootstrap_updateNative(
    mut env: JNIEnv<'_>,
    _class: JClass<'_>,
    root: JString<'_>,
    package: JString<'_>,
    spki: JByteArray<'_>,
    foreground: jboolean,
) -> jint {
    let result = (|| {
        let package: String = env
            .get_string(&package)
            .map_err(|_| Error::WrongTarget)?
            .into();
        if package != PACKAGE {
            return Err(Error::WrongTarget);
        }
        let root: String = env
            .get_string(&root)
            .map_err(|_| Error::BadArtifact)?
            .into();
        let trust = checked(
            "APK signing certificate trust",
            installed_trust(&env, &spki),
        )?;
        let store = checked("store initialization", Store::new(Path::new(&root)))?;
        let staged = checked("background update", stage(&store, &trust))?;
        Ok::<i32, Error>(match (staged, foreground != JNI_FALSE) {
            (false, _) => 0,
            (true, true) => 1,
            (true, false) => 2,
        })
    })();
    result.unwrap_or(-1)
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_rycont_outerlock_ShellPackageInstaller_stageNative(
    mut env: JNIEnv<'_>,
    _class: JClass<'_>,
    root: JString<'_>,
    package: JString<'_>,
    spki: JByteArray<'_>,
    _installed: jni::sys::jlong,
) -> jint {
    use std::os::fd::IntoRawFd;
    let result = (|| {
        if cfg!(feature = "android-diagnostic") {
            return Err(Error::WrongTarget);
        }
        let package: String = env
            .get_string(&package)
            .map_err(|_| Error::WrongTarget)?
            .into();
        if package != PACKAGE {
            return Err(Error::WrongTarget);
        }
        let root: String = env
            .get_string(&root)
            .map_err(|_| Error::BadArtifact)?
            .into();
        let store = Store::new(Path::new(&root))?;
        let time = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| Error::Stale)?
            .as_secs();
        let mut trust = installed_trust(&env, &spki)?;
        trust.target = Target::AndroidShellApk;
        let feed = Feed::default();
        let manifest = feed.fetch(&trust, time)?;
        let artifact = feed.stage(&store, &trust, &manifest)?;
        Ok::<_, Error>(artifact.into_file().into_raw_fd())
    })();
    result.unwrap_or(-1)
}

type ShellCall = unsafe extern "system" fn(*mut RawEnv, jclass, jbyteArray) -> jbyteArray;
// One runtime mapping per service process: the descriptor is dup'd to the service
// by Binder, so the fd it maps is its own and never needs the app's directory.
static SERVICE: OnceLock<ShellCall> = OnceLock::new();

/// The last linker refusal, so the log names the attempt that failed and why.
fn linker_reason() -> String {
    let reason = unsafe { dlerror() };
    if reason.is_null() {
        "no dlerror".to_string()
    } else {
        unsafe { CStr::from_ptr(reason).to_string_lossy().into_owned() }
    }
}

fn try_descriptor(fd: c_int) -> Result<*mut c_void, String> {
    let info = AndroidDlInfo {
        flags: USE_LIBRARY_FD,
        reserved_addr: std::ptr::null_mut(),
        reserved_size: 0,
        relro_fd: -1,
        library_fd: fd,
        library_fd_offset: 0,
        library_namespace: std::ptr::null_mut(),
    };
    let handle = unsafe { android_dlopen_ext(c"libouterlock.so".as_ptr(), RTLD_NOW, &info) };
    if handle.is_null() {
        Err(linker_reason())
    } else {
        Ok(handle)
    }
}

/// Reads the whole descriptor. The app hands over the verified runtime file, and
/// this process cannot open the app's private slot, so the bytes travel with the fd.
fn read_descriptor(fd: c_int) -> Result<Vec<u8>, String> {
    use std::io::{Read, Seek, SeekFrom};
    use std::os::fd::FromRawFd;
    let mut file = unsafe { std::fs::File::from_raw_fd(fd) };
    file.seek(SeekFrom::Start(0)).map_err(|e| format!("seek: {e}"))?;
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes).map_err(|e| format!("read: {e}"))?;
    Ok(bytes)
}

fn digest(bytes: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let hash = Sha256::digest(bytes);
    let mut text = String::with_capacity(hash.len() * 2);
    for byte in hash {
        text.push_str(&format!("{byte:02x}"));
    }
    text
}

/// An anonymous executable-mappable file, so nothing in the app's private slot is
/// mapped by this process.
fn memfd(bytes: &[u8]) -> Result<c_int, String> {
    use std::io::Write;
    use std::os::fd::FromRawFd;
    let name = c"outerlock-runtime";
    let fd = unsafe {
        libc::syscall(
            libc::SYS_memfd_create as libc::c_long,
            name.as_ptr(),
            libc::MFD_CLOEXEC as libc::c_long,
        ) as c_int
    };
    if fd < 0 {
        return Err(format!("memfd_create: {}", std::io::Error::last_os_error()));
    }
    let mut file = unsafe { std::fs::File::from_raw_fd(fd) };
    file.write_all(bytes)
        .map_err(|e| format!("memfd write: {e}"))?;
    file.sync_all().map_err(|e| format!("memfd sync: {e}"))?;
    Ok(std::os::fd::IntoRawFd::into_raw_fd(file))
}

/// A file this process owns, in the one directory the shell user may write.
fn shell_file(bytes: &[u8]) -> Result<std::path::PathBuf, String> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let path = std::path::PathBuf::from(format!(
        "/data/local/tmp/outerlock-runtime-{}.so",
        std::process::id()
    ));
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o700)
        .open(&path)
        .map_err(|e| format!("open {}: {e}", path.display()))?;
    file.write_all(bytes)
        .map_err(|e| format!("write {}: {e}", path.display()))?;
    file.sync_all()
        .map_err(|e| format!("sync {}: {e}", path.display()))?;
    Ok(path)
}

fn try_path(path: &std::path::Path) -> Result<*mut c_void, String> {
    let name = std::ffi::CString::new(path.as_os_str().as_encoded_bytes())
        .map_err(|_| "path is not a C string".to_string())?;
    let handle = unsafe { android_dlopen_ext(name.as_ptr(), RTLD_NOW, std::ptr::null()) };
    if handle.is_null() {
        Err(linker_reason())
    } else {
        Ok(handle)
    }
}

/// Maps the runtime descriptor the app handed over and resolves its service entry.
///
/// The descriptor itself is the first attempt. The linker refused the exec mapping
/// of the app's private inode on the device, so the same bytes are tried through a
/// memory file and then through a file this process owns; each attempt logs its own
/// result, so one device run says which route works.
#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_rycont_outerlock_OuterlockShellService_nativeUseRuntime(
    mut env: JNIEnv<'_>,
    _class: JClass<'_>,
    fd: jint,
    expected: JString<'_>,
) -> jboolean {
    if SERVICE.get().is_some() {
        return JNI_TRUE;
    }
    if fd < 0 {
        diagnostic_note(format_args!("service: no runtime descriptor (fd={fd})"));
        return JNI_FALSE;
    }
    let expected: String = env.get_string(&expected).map(Into::into).unwrap_or_default();
    // The bytes are checked against the digest the app verified before anything maps
    // them, so this process never executes a payload it cannot account for.
    let bytes = match read_descriptor(fd) {
        Ok(bytes) => bytes,
        Err(error) => {
            diagnostic_note(format_args!("service: reading the runtime descriptor failed: {error}"));
            return JNI_FALSE;
        }
    };
    let found = digest(&bytes);
    if expected.is_empty() {
        diagnostic_note(format_args!(
            "service: the app sent no runtime hash; refusing to map (got {found})"
        ));
        return JNI_FALSE;
    }
    if !found.eq_ignore_ascii_case(&expected) {
        diagnostic_note(format_args!(
            "service: runtime hash mismatch: got {found} expected {expected}"
        ));
        return JNI_FALSE;
    }
    diagnostic_note(format_args!(
        "service: runtime verified, {} bytes sha256={found}",
        bytes.len()
    ));
    let handle = match try_descriptor(fd) {
        Ok(handle) => {
            diagnostic_note(format_args!("service: mapped the descriptor directly (fd={fd})"));
            handle
        }
        Err(reason) => {
            diagnostic_note(format_args!(
                "service: mapping the runtime descriptor failed: {reason} (fd={fd})"
            ));
            // The verified bytes are already in hand, so try the two routes this
            // process is allowed to own.
            let mut mapped = None;
            match memfd(&bytes) {
                Ok(mem) => match try_descriptor(mem) {
                    Ok(found) => {
                        diagnostic_note(format_args!("service: mapped the memory file (fd={mem})"));
                        mapped = Some(found);
                    }
                    Err(reason) => {
                        diagnostic_note(format_args!("service: mapping the memory file failed: {reason}"));
                        unsafe { libc::close(mem) };
                    }
                },
                Err(error) => diagnostic_note(format_args!("service: memory file unavailable: {error}")),
            }
            if mapped.is_none() {
                match shell_file(&bytes) {
                    Ok(path) => match try_path(&path) {
                        Ok(found) => {
                            diagnostic_note(format_args!("service: mapped {}", path.display()));
                            // The mapping holds the inode; the copy need not stay.
                            let _ = std::fs::remove_file(&path);
                            mapped = Some(found);
                        }
                        Err(reason) => {
                            diagnostic_note(format_args!(
                                "service: mapping {} failed: {reason}",
                                path.display()
                            ));
                            let _ = std::fs::remove_file(&path);
                        }
                    },
                    Err(error) => diagnostic_note(format_args!("service: shell-owned file unavailable: {error}")),
                }
            }
            match mapped {
                Some(found) => found,
                None => return JNI_FALSE,
            }
        }
    };
    match unsafe {
        symbol::<ShellCall>(
            handle,
            c"Java_dev_rycont_outerlock_OuterlockShellService_nativeCall",
        )
    } {
        Ok(call) => {
            let stored = SERVICE.set(call).is_ok();
            diagnostic_note(format_args!("service: runtime mapped, entry resolved={stored}"));
            if stored { JNI_TRUE } else { JNI_FALSE }
        }
        Err(_) => {
            diagnostic_note(format_args!("service: runtime has no shell entry point"));
            JNI_FALSE
        }
    }
}

/// Forwards the service's byte pipe into the mapped runtime.
#[unsafe(no_mangle)]
pub unsafe extern "system" fn Java_dev_rycont_outerlock_OuterlockShellService_nativeCall(
    env: *mut RawEnv,
    class: jclass,
    request: jbyteArray,
) -> jbyteArray {
    SERVICE.get().map_or(std::ptr::null_mut(), |call| unsafe {
        (call)(env, class, request)
    })
}

/// An open descriptor of the committed runtime, for the shell service process,
/// which cannot read the app's private store. Ownership moves to the caller.
#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_rycont_outerlock_RuntimeBootstrap_activeRuntimeFd(
    _env: JNIEnv<'_>,
    _class: JClass<'_>,
) -> jint {
    use std::os::fd::IntoRawFd;
    let Some(loaded) = LIBRARY.get() else {
        return -1;
    };
    match loaded.store.open_active(&loaded.trust) {
        Ok(Some(artifact)) => artifact.into_file().into_raw_fd(),
        _ => -1,
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_rycont_outerlock_RuntimeBootstrap_readyNative(
    _env: JNIEnv<'_>,
    _class: JClass<'_>,
) -> jboolean {
    let result = (|| {
        // The window is up. Nothing to commit: the running release is the active
        // one, and a crash from here is what marks it bad on the next start.
        LIBRARY.get().ok_or(Error::BadArtifact)?;
        Ok::<(), Error>(())
    })();
    if result.is_ok() { JNI_TRUE } else { JNI_FALSE }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn ANativeActivity_onCreate(
    activity: *mut c_void,
    state: *mut c_void,
    len: usize,
) {
    if let Some(loaded) = LIBRARY.get() {
        unsafe { (loaded.activity)(activity, state, len) }
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "system" fn Java_dev_rycont_outerlock_OuterlockJobs_runNative(
    env: *mut RawEnv,
    class: jclass,
    services: jobject,
    kind: jint,
) -> jboolean {
    LIBRARY.get().map_or(JNI_FALSE, |loaded| unsafe {
        (loaded.job)(env, class, services, kind)
    })
}

#[unsafe(no_mangle)]
pub unsafe extern "system" fn Java_dev_rycont_outerlock_HomeReceiver_runArrival(
    env: *mut RawEnv,
    class: jclass,
    services: jobject,
    generation: jstring,
) -> jboolean {
    LIBRARY.get().map_or(JNI_FALSE, |loaded| unsafe {
        (loaded.arrival)(env, class, services, generation)
    })
}

#[unsafe(no_mangle)]
pub unsafe extern "system" fn Java_dev_rycont_outerlock_OuterlockActivity_nativePasskeyResult(
    env: *mut RawEnv,
    class: jclass,
    flow: jstring,
    assertion: jstring,
    cancelled: jboolean,
) {
    if let Some(loaded) = LIBRARY.get() {
        unsafe { (loaded.passkey)(env, class, flow, assertion, cancelled) }
    }
}
