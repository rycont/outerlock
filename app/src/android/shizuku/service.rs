//! Shizuku UserService 쪽 구현. 셸(UID 2000) 프로세스에서 돌면서 IPackageManager를
//! 직접 부른다. 앱은 byte[] 하나로 요청하고, 해석과 호출은 전부 여기서 한다.
//! 셸 텍스트(dumpsys, pm, cmd)는 쓰지 않는다.

use jni::JNIEnv;
use jni::objects::{JByteArray, JClass, JObject, JObjectArray, JString, JValue};
use jni::sys::jbyteArray;
use serde::{Deserialize, Serialize};

const SHELL_PACKAGE: &str = "com.android.shell";

#[derive(Serialize, Deserialize, Debug)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum Request {
    Installed,
    State { packages: Vec<String> },
    Suspend { packages: Vec<String> },
    Unsuspend { packages: Vec<String> },
    SetEnabled { package: String, state: i32 },
}

#[derive(Serialize, Deserialize, Default, Debug)]
pub struct Reply {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub installed: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub packages: Vec<PackageState>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub refused: Vec<String>,
}

#[derive(Serialize, Deserialize, Debug, PartialEq)]
pub struct PackageState {
    pub name: String,
    pub installed: bool,
    pub suspended: bool,
    pub enabled: i32,
}

fn fail(message: impl Into<String>) -> Reply {
    Reply {
        ok: false,
        error: Some(message.into()),
        ..Reply::default()
    }
}

/// IPackageManager 프록시. ServiceManager가 돌려준 바인더에 asInterface를 건다.
fn package_manager<'l>(env: &mut JNIEnv<'l>) -> Result<JObject<'l>, String> {
    let name = env.new_string("package").map_err(|e| e.to_string())?;
    let binder = env
        .call_static_method(
            "android/os/ServiceManager",
            "getService",
            "(Ljava/lang/String;)Landroid/os/IBinder;",
            &[JValue::Object(&name)],
        )
        .and_then(|v| v.l())
        .map_err(|e| format!("service manager: {e}"))?;
    let stub = env
        .find_class("android/content/pm/IPackageManager$Stub")
        .map_err(|e| format!("stub: {e}"))?;
    env.call_static_method(
        jni::objects::JClass::from(stub),
        "asInterface",
        "(Landroid/os/IBinder;)Landroid/content/pm/IPackageManager;",
        &[JValue::Object(&binder)],
    )
    .and_then(|v| v.l())
    .map_err(|e| format!("asInterface: {e}"))
}

fn clear(env: &mut JNIEnv) {
    if env.exception_check().unwrap_or(false) {
        let _ = env.exception_clear();
    }
}

/// What this device's package-manager proxy actually offers. The apply needs no
/// device-wide listing any more, but the answer says which calls exist here, so
/// a version difference is visible in the log instead of a NoSuchMethodError.
fn log_hidden_api(env: &mut JNIEnv, pm: &JObject) {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        let names = || -> Option<Vec<String>> {
            let class = env
                .call_method(pm, "getClass", "()Ljava/lang/Class;", &[])
                .and_then(|v| v.l())
                .ok()?;
            let methods = env
                .call_method(
                    &class,
                    "getDeclaredMethods",
                    "()[Ljava/lang/reflect/Method;",
                    &[],
                )
                .and_then(|v| v.l())
                .ok()?;
            let methods = jni::objects::JObjectArray::from(methods);
            let length = env.get_array_length(&methods).ok()?;
            let mut found = Vec::new();
            for index in 0..length {
                let method = env
                    .get_object_array_element(&methods, index)
                    .ok()?;
                let name = env
                    .call_method(&method, "getName", "()Ljava/lang/String;", &[])
                    .and_then(|v| v.l())
                    .ok()?;
                if name.is_null() {
                    continue;
                }
                let name: String = env.get_string(&JString::from(name)).ok()?.into();
                if name.contains("InstalledPackages")
                    || name.contains("Suspend")
                    || name.contains("EnabledSetting")
                {
                    found.push(name);
                }
            }
            found.sort();
            found.dedup();
            Some(found)
        }();
        match names {
            Some(found) => crate::alog!("service: proxy methods {}", found.join(",")),
            None => crate::alog!("service: proxy methods unreadable"),
        }
    });
}

/// 설치된 패키지 이름. 인터페이스 서명은 안드로이드 버전마다 다르고, 없는 서명을
/// 부르면 NoSuchMethodError로 apply 전체가 죽는다(안드로이드 17에서 그랬다).
/// 있는 서명을 차례로 시도하고, 하나도 없으면 이름 대신 이유를 돌려준다.
fn installed(env: &mut JNIEnv, pm: &JObject) -> Result<Vec<String>, String> {
    const CALLS: [(&str, u8); 4] = [
        ("(JI)Landroid/content/pm/ParceledListSlice;", 2),
        ("(J)Landroid/content/pm/ParceledListSlice;", 1),
        ("(JI)Landroid/content/pm/ParceledListSlice;", 3),
        ("(I)Landroid/content/pm/ParceledListSlice;", 4),
    ];
    let mut failures: Vec<String> = Vec::new();
    for (signature, shape) in CALLS {
        let slice = match shape {
            1 => env.call_method(pm, "getInstalledPackages", signature, &[JValue::Long(0)]),
            3 => env.call_method(
                pm,
                "getInstalledPackages",
                signature,
                &[JValue::Long(0), JValue::Int(0), JValue::Int(0)],
            ),
            4 => env.call_method(pm, "getInstalledPackages", signature, &[JValue::Int(0)]),
            _ => env.call_method(
                pm,
                "getInstalledPackages",
                signature,
                &[JValue::Long(0), JValue::Int(0)],
            ),
        }
        .and_then(|value| value.l());
        let slice = match slice {
            Ok(slice) => slice,
            Err(error) => {
                clear(env);
                failures.push(format!("{signature}: {error}"));
                continue;
            }
        };
        if slice.is_null() {
            failures.push(format!("{signature}: null"));
            continue;
        }
        match package_names(env, &slice) {
            Ok(names) => return Ok(names),
            Err(error) => {
                clear(env);
                failures.push(format!("{signature}: {error}"));
            }
        }
    }
    Err(format!(
        "getInstalledPackages 없음 ({})",
        failures.join("; ")
    ))
}

/// ParceledListSlice.getList() → List<ApplicationInfo> → packageName.
fn package_names(env: &mut JNIEnv, slice: &JObject) -> Result<Vec<String>, String> {
    let list = env
        .call_method(slice, "getList", "()Ljava/util/List;", &[])
        .and_then(|v| v.l())
        .map_err(|e| format!("getList: {e}"))?;
    let size = env
        .call_method(&list, "size", "()I", &[])
        .and_then(|v| v.i())
        .map_err(|e| format!("size: {e}"))?;
    let mut names = Vec::with_capacity(size.max(0) as usize);
    for index in 0..size {
        let info = env
            .call_method(&list, "get", "(I)Ljava/lang/Object;", &[JValue::Int(index)])
            .and_then(|v| v.l())
            .map_err(|e| format!("get({index}): {e}"))?;
        let name = env
            .get_field(&info, "packageName", "Ljava/lang/String;")
            .and_then(|v| v.l())
            .map_err(|e| format!("packageName: {e}"))?;
        if !name.is_null() {
            let name: String = env
                .get_string(&JString::from(name))
                .map_err(|e| e.to_string())?
                .into();
            names.push(name);
        }
    }
    names.sort();
    names.dedup();
    Ok(names)
}

/// ApplicationInfo.FLAG_SUSPENDED: set while the package is suspended for the user.
const FLAG_SUSPENDED: i32 = 0x4000_0000;

/// 패키지 하나의 사실: 설치됨, 서스펜드됨. 읽지 못한 것은 오류다. 여기서 false로
/// 뭉개면 아무것도 풀지 않고 성공했다고 보고하게 된다(실제로 그렇게 났다).
fn facts(env: &mut JNIEnv, pm: &JObject, package: &str) -> Result<(bool, bool), String> {
    let name = env.new_string(package).map_err(|e| format!("name: {e}"))?;
    let long_call = env.call_method(
        pm,
        "getApplicationInfo",
        "(Ljava/lang/String;JI)Landroid/content/pm/ApplicationInfo;",
        &[JValue::Object(&name), JValue::Long(0), JValue::Int(0)],
    );
    let info = match long_call {
        Ok(value) => value.l(),
        Err(_) => {
            clear(env);
            env.call_method(
                pm,
                "getApplicationInfo",
                "(Ljava/lang/String;II)Landroid/content/pm/ApplicationInfo;",
                &[JValue::Object(&name), JValue::Int(0), JValue::Int(0)],
            )
            .and_then(|value| value.l())
        }
    };
    let info = match info {
        Ok(info) => info,
        Err(_) => {
            let detail = thrown(env).unwrap_or_else(|| "getApplicationInfo".to_string());
            clear(env);
            // NameNotFoundException is the one answer that means "not installed".
            if detail.contains("NameNotFoundException") {
                return Ok((false, false));
            }
            return Err(format!("getApplicationInfo {package}: {detail}"));
        }
    };
    if info.is_null() {
        return Ok((false, false));
    }
    // The flags carry the suspended bit, so one read answers both questions.
    let flags = env
        .get_field(&info, "flags", "I")
        .and_then(|value| value.i())
        .ok();
    let suspended = match flags {
        Some(flags) => flags & FLAG_SUSPENDED != 0,
        None => {
            clear(env);
            match env.call_method(
                pm,
                "isPackageSuspendedForUser",
                "(Ljava/lang/String;I)Z",
                &[JValue::Object(&name), JValue::Int(0)],
            ) {
                Ok(value) => value
                    .z()
                    .map_err(|e| format!("isPackageSuspendedForUser {package}: {e}"))?,
                Err(_) => {
                    let detail = thrown(env)
                        .unwrap_or_else(|| "isPackageSuspendedForUser".to_string());
                    clear(env);
                    return Err(format!("isPackageSuspendedForUser {package}: {detail}"));
                }
            }
        }
    };
    Ok((true, suspended))
}

fn enabled_setting(env: &mut JNIEnv, pm: &JObject, package: &str) -> i32 {
    let name = match env.new_string(package) {
        Ok(name) => name,
        Err(_) => return -1,
    };
    let value = env.call_method(
        pm,
        "getApplicationEnabledSetting",
        "(Ljava/lang/String;I)I",
        &[JValue::Object(&name), JValue::Int(0)],
    );
    match value {
        Ok(value) => value.i().unwrap_or(-1),
        Err(_) => {
            clear(env);
            -1
        }
    }
}

/// setPackagesSuspended의 인자 모양은 안드로이드 버전마다 다르다. 어떤 모양이 있는지는
/// ShellPackageApi가 이 기기의 인터페이스에서 이름으로 찾아 로그에 남기고, 인자는 타입에 맞춰
/// 채운다. 여기서는 그 호출만 하고, 실패하면 예외의 클래스와 메시지를 그대로 돌려준다.
fn set_suspended(
    env: &mut JNIEnv,
    _pm: &JObject,
    packages: &[String],
    want: bool,
) -> Result<Vec<String>, String> {
    let array = env
        .new_object_array(packages.len() as i32, "java/lang/String", JObject::null())
        .map_err(|e| e.to_string())?;
    for (index, package) in packages.iter().enumerate() {
        let name = env.new_string(package).map_err(|e| e.to_string())?;
        env.set_object_array_element(&array, index as i32, &name)
            .map_err(|e| e.to_string())?;
    }
    let refused = env
        .call_static_method(
            "dev/rycont/outerlock/ShellPackageApi",
            "setSuspended",
            "([Ljava/lang/String;Z)[Ljava/lang/String;",
            &[JValue::Object(&array), JValue::Bool(u8::from(want))],
        )
        .and_then(|value| value.l());
    let refused = match refused {
        Ok(object) => object,
        Err(error) => {
            let detail = thrown(env).unwrap_or_else(|| error.to_string());
            clear(env);
            return Err(format!("setPackagesSuspended: {detail}"));
        }
    };
    let mut names = Vec::new();
    if !refused.is_null() {
        let array = JObjectArray::from(refused);
        let len = env.get_array_length(&array).unwrap_or(0);
        for index in 0..len {
            let element = env
                .get_object_array_element(&array, index)
                .map_err(|e| e.to_string())?;
            if !element.is_null() {
                let name: String = env
                    .get_string(&JString::from(element))
                    .map_err(|e| e.to_string())?
                    .into();
                names.push(name);
            }
        }
    }
    Ok(names)
}

/// 걸려 있는 예외의 클래스와 메시지. 무엇이 실패했는지 로그에 남기기 위해서만 쓴다.
fn thrown(env: &mut JNIEnv) -> Option<String> {
    if !env.exception_check().unwrap_or(false) {
        return None;
    }
    let error = env.exception_occurred().ok()?;
    let object = env
        .call_method(&error, "toString", "()Ljava/lang/String;", &[])
        .ok()
        .and_then(|value| value.l().ok())?;
    let text = if object.is_null() {
        None
    } else {
        env.get_string(&JString::from(object))
            .ok()
            .map(String::from)
    };
    env.exception_clear().ok()?;
    text
}

fn set_enabled(env: &mut JNIEnv, pm: &JObject, package: &str, state: i32) -> Result<(), String> {
    let name = env.new_string(package).map_err(|e| e.to_string())?;
    let shell = env.new_string(SHELL_PACKAGE).map_err(|e| e.to_string())?;
    env.call_method(
        pm,
        "setApplicationEnabledSetting",
        "(Ljava/lang/String;IIILjava/lang/String;)V",
        &[
            JValue::Object(&name),
            JValue::Int(state),
            JValue::Int(0),
            JValue::Int(0),
            JValue::Object(&shell),
        ],
    )
    .map(|_| ())
    .map_err(|e| format!("setApplicationEnabledSetting: {e}"))
}

fn handle(env: &mut JNIEnv, request: Request) -> Result<Reply, String> {
    let pm = package_manager(env)?;
    match request {
        Request::Installed => Ok(Reply {
            ok: true,
            installed: installed(env, &pm)?,
            ..Reply::default()
        }),
        Request::State { packages } => {
            log_hidden_api(env, &pm);
            let mut states = Vec::with_capacity(packages.len());
            for package in packages {
                // A read that fails fails the whole reply: the caller must never
                // plan an apply from a state it could not read.
                let (is_installed, is_suspended) = facts(env, &pm, &package)?;
                states.push(PackageState {
                    suspended: is_suspended,
                    enabled: if is_installed { enabled_setting(env, &pm, &package) } else { -1 },
                    installed: is_installed,
                    name: package,
                });
            }
            Ok(Reply {
                ok: true,
                packages: states,
                ..Reply::default()
            })
        }
        Request::Suspend { packages } => {
            let refused = set_suspended(env, &pm, &packages, true)?;
            Ok(Reply { ok: true, refused, ..Reply::default() })
        }
        Request::Unsuspend { packages } => {
            let refused = set_suspended(env, &pm, &packages, false)?;
            Ok(Reply { ok: true, refused, ..Reply::default() })
        }
        Request::SetEnabled { package, state } => {
            set_enabled(env, &pm, &package, state)?;
            Ok(Reply {
                ok: true,
                ..Reply::default()
            })
        }
    }
}

/// 앱 프로세스에서 서비스로 요청을 보낸다. 바인딩이 없으면 Err.
/// 앱 클래스는 이름으로 찾지 않는다. 네이티브 스레드를 붙여 FindClass를 하면
/// 시스템 로더가 먼저 보여 앱 클래스를 못 찾고, 그 실패는 조용히 폴백으로
/// 사라진다. 앱이 넘겨준 로더로 찾으면 어느 스레드에서든 같은 클래스가 나온다.
pub fn app_class<'l>(
    env: &mut JNIEnv<'l>,
    loader: &JObject<'l>,
    class_name: &str,
) -> Result<JClass<'l>, String> {
    let name = env.new_string(class_name).map_err(|e| e.to_string())?;
    let class = env
        .call_method(
            loader,
            "loadClass",
            "(Ljava/lang/String;)Ljava/lang/Class;",
            &[JValue::Object(&name)],
        )
        .and_then(|value| value.l())
        .map_err(|e| format!("loadClass {class_name}: {e}"))?;
    Ok(JClass::from(class))
}

pub fn call<'l>(
    env: &mut JNIEnv<'l>,
    loader: &JObject<'l>,
    request: &Request,
) -> Result<Reply, String> {
    let bridge = app_class(env, loader, "dev.rycont.outerlock.ShellBridge")?;
    let bootstrap = app_class(env, loader, "dev.rycont.outerlock.RuntimeBootstrap")?;
    let bound = env
        .call_static_method(&bridge, "ensure", "()Z", &[])
        .and_then(|value| value.z())
        .map_err(|error| format!("bind: {error}"))?;
    if !bound {
        // The screen gets the reason, not a generic failure: a frozen Shizuku app
        // and a missing grant need different things from him.
        let reason = match env
            .call_static_method(&bridge, "failureReason", "()Ljava/lang/String;", &[])
            .and_then(|value| value.l())
        {
            Ok(object) if !object.is_null() => {
                let text = JString::from(object);
                env.get_string(&text).map(String::from).unwrap_or_default()
            }
            _ => String::new(),
        };
        return Err(match reason.as_str() {
            "shizuku-frozen" => "Shizuku 앱이 절전으로 멈춰 있어요. Shizuku를 열어 주세요",
            "permission" => "Shizuku 권한이 필요해요",
            "bind-timeout" => "Shizuku 서비스가 응답하지 않아요",
            _ => "셸 서비스가 연결되지 않았어요",
        }
        .to_string());
    }
    let body = serde_json::to_vec(request).map_err(|error| error.to_string())?;
    let request = env
        .byte_array_from_slice(&body)
        .map_err(|error| error.to_string())?;
    // The service runs as uid 2000 and cannot open the app's private runtime slot,
    // so it gets a descriptor of the verified library instead.
    let descriptor = env
        .call_static_method(
            &bootstrap,
            "activeRuntimeFd",
            "()I",
            &[],
        )
        .and_then(|value| value.i())
        .unwrap_or(-1);
    let reply = if descriptor >= 0 {
        env.call_static_method(
            &bridge,
            "callWithRuntime",
            "(I[B)[B",
            &[JValue::Int(descriptor), JValue::Object(&request)],
        )
    } else {
        env.call_static_method(
            &bridge,
            "call",
            "([B)[B",
            &[JValue::Object(&request)],
        )
    }
    .and_then(|value| value.l())
    .map_err(|error| format!("call: {error}"))?;
    if reply.is_null() {
        return Err("empty reply".to_string());
    }
    let bytes = env
        .convert_byte_array(JByteArray::from(reply))
        .map_err(|error| error.to_string())?;
    serde_json::from_slice(&bytes).map_err(|error| format!("reply: {error}"))
}

/// 이 앱의 패키지 이름(셸 서비스에 넣지 않기 위해).
pub fn own_package<'l>(env: &mut JNIEnv<'l>, loader: &JObject<'l>) -> Option<String> {
    let bridge = app_class(env, loader, "dev.rycont.outerlock.ShellBridge").ok()?;
    let value = env
        .call_static_method(&bridge, "packageName", "()Ljava/lang/String;", &[])
        .and_then(|value| value.l())
        .ok()?;
    if value.is_null() {
        return None;
    }
    env.get_string(&JString::from(value)).ok().map(|text| text.into())
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_rycont_outerlock_OuterlockShellService_nativeCall<'l>(
    mut env: JNIEnv<'l>,
    _class: JObject<'l>,
    request: JByteArray<'l>,
) -> jbyteArray {
    let body = match env.convert_byte_array(&request) {
        Ok(body) => body,
        Err(error) => return encode(&mut env, fail(format!("request: {error}"))),
    };
    let reply = match serde_json::from_slice::<Request>(&body) {
        Ok(request) => handle(&mut env, request).unwrap_or_else(|error| fail(error)),
        Err(error) => fail(format!("bad request: {error}")),
    };
    encode(&mut env, reply)
}

fn encode(env: &mut JNIEnv, reply: Reply) -> jbyteArray {
    let body = serde_json::to_vec(&reply).unwrap_or_else(|_| b"{\"ok\":false}".to_vec());
    match env.byte_array_from_slice(&body) {
        Ok(array) => array.into_raw(),
        Err(_) => std::ptr::null_mut(),
    }
}
