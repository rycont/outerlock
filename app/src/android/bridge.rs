use crate::{
    api::Error,
    controller::Command,
    model::LockState,
    passkey::{self, BrowserResult, LoginAttempt},
    platform::Platform,
};
use jni::{
    JNIEnv, JavaVM,
    objects::{GlobalRef, JObject, JString, JValue},
    sys::{JNI_FALSE, JNI_TRUE, jboolean, jint},
};
use std::{
    collections::BTreeSet,
    sync::{Arc, Mutex, OnceLock, mpsc::Sender},
};

/// The app's own class loader, kept once so a native thread can reach app
/// classes by name.
static APP_LOADER: OnceLock<GlobalRef> = OnceLock::new();

fn app_loader<'a, 'b>(
    env: &mut JNIEnv<'a>,
    services: &JObject<'b>,
) -> Result<GlobalRef, jni::errors::Error> {
    if let Some(loader) = APP_LOADER.get() {
        return Ok(loader.clone());
    }
    let class = env
        .call_method(services, "getClass", "()Ljava/lang/Class;", &[])?
        .l()?;
    let loader = env
        .call_method(&class, "getClassLoader", "()Ljava/lang/ClassLoader;", &[])?
        .l()?;
    let global = env.new_global_ref(&loader)?;
    let _ = APP_LOADER.set(global.clone());
    Ok(global)
}
use zeroize::Zeroizing;

struct Phone {
    vm: JavaVM,
    object: GlobalRef,
}
impl Phone {
    fn from_java(env: &mut JNIEnv<'_>, services: &JObject<'_>) -> Result<Self, Error> {
        Ok(Self {
            vm: env.get_java_vm().map_err(|_| Error::Store)?,
            object: env.new_global_ref(services).map_err(|_| Error::Store)?,
        })
    }
    fn call<T>(
        &self,
        work: impl FnOnce(&mut JNIEnv<'_>, &JObject<'_>) -> jni::errors::Result<T>,
    ) -> Result<T, Error> {
        let mut attached = self.vm.attach_current_thread().map_err(|_| Error::Store)?;
        let result = attached.with_local_frame(8, |env| work(env, self.object.as_obj()));
        if attached.exception_check().unwrap_or(false) {
            let _ = attached.exception_clear();
            return Err(Error::Store);
        }
        result.map_err(|_| Error::Store)
    }
    fn text(&self, method: &str) -> Result<String, Error> {
        self.call(|env, o| {
            let j = JString::from(
                env.call_method(o, method, "()Ljava/lang/String;", &[])?
                    .l()?,
            );
            if j.is_null() {
                return Err(jni::errors::Error::NullPtr("Java result"));
            }
            Ok(env.get_string(&j)?.into())
        })
    }
    fn bool(&self, name: &str) -> bool {
        self.call(|env, o| env.call_method(o, name, "()Z", &[])?.z())
            .unwrap_or(false)
    }
    /// 앱 클래스로더에서 정적 메서드를 찾아 boolean으로 부른다. 서비스 쪽
    /// 호출과 같은 방식이라, 답을 못 받으면 `None`이다.
    fn static_bool(&self, class_name: &str, method: &str) -> Option<bool> {
        self.call(|env, services| {
            let loader = app_loader(env, services)?;
            let class = crate::android::shizuku::service::app_class(env, loader.as_obj(), class_name)
                .map_err(|_| jni::errors::Error::JniCall(jni::errors::JniError::Unknown))?;
            env.call_static_method(&class, method, "()Z", &[])?.z()
        })
        .ok()
    }
    fn bool_arg(&self, name: &str, value: &str) -> bool {
        self.call(|env, o| {
            let s = env.new_string(value)?;
            env.call_method(o, name, "(Ljava/lang/String;)Z", &[JValue::Object(&s)])?
                .z()
        })
        .unwrap_or(false)
    }
    fn put(&self, name: &str, value: &str) -> Result<(), Error> {
        self.call(|env, o| {
            let s = env.new_string(value)?;
            env.call_method(o, name, "(Ljava/lang/String;)Z", &[JValue::Object(&s)])?
                .z()
        })?
        .then_some(())
        .ok_or(Error::Store)
    }
}
impl Platform for Phone {
    fn device_secret(&self) -> Option<String> {
        self.text("loadDeviceSecret").ok().filter(|value| !value.is_empty())
    }
    fn save_device_secret(&self, secret: &str) -> Result<(), Error> {
        self.put("saveDeviceSecret", secret)
    }
    fn push_token(&self) -> Option<String> {
        self.text("pushToken").ok().filter(|value| !value.is_empty())
    }
    fn push_is_registered(&self, token: &str) -> bool {
        self.bool_arg("pushIsRegistered", token)
    }
    fn mark_push_registered(&self, token: &str) {
        let _ = self.put("markPushRegistered", token);
    }
    fn is_phone(&self) -> bool {
        true
    }
    fn application_label(&self, package: &str) -> Option<String> {
        self.call(|env, object| {
            let input = env.new_string(package)?;
            let result = JString::from(
                env.call_method(
                    object,
                    "applicationLabel",
                    "(Ljava/lang/String;)Ljava/lang/String;",
                    &[JValue::Object(&input)],
                )?
                .l()?,
            );
            if result.is_null() {
                return Ok(None);
            }
            Ok(Some(env.get_string(&result)?.into()))
        })
        .ok()
        .flatten()
    }
    fn runtime_label(&self) -> Option<String> {
        self.text("runtimeVersion").ok().filter(|text| !text.is_empty())
    }
    fn signal_runtime_ready(&self) {
        let _ = self.bool("runtimeReady");
    }
    fn ui_is_active(&self) -> bool {
        self.bool("uiIsActive")
    }
    fn read_session(&self) -> Result<Option<Zeroizing<String>>, Error> {
        self.text("loadOwnerSession")
            .map(|s| (!s.is_empty()).then(|| Zeroizing::new(s)))
    }
    fn save_session(&self, token: &str) -> Result<(), Error> {
        self.put("saveOwnerSession", token)
    }
    fn begin_passkey(
        &self,
        attempt: &LoginAttempt,
        commands: Sender<Command>,
    ) -> Result<(), Error> {
        let options = attempt.credential_options()?;
        *AUTH_CALLBACK.lock().map_err(|_| Error::Store)? =
            Some((attempt.flow_id().to_owned(), commands));
        let started = self.call(|env, o| {
            let flow = env.new_string(attempt.flow_id())?;
            let json = env.new_string(&options)?;
            env.call_method(
                o,
                "requestPasskey",
                "(Ljava/lang/String;Ljava/lang/String;)Z",
                &[JValue::Object(&flow), JValue::Object(&json)],
            )?
            .z()
        });
        if started.unwrap_or(false) {
            Ok(())
        } else {
            if let Ok(mut target) = AUTH_CALLBACK.lock() {
                *target = None;
            }
            Err(Error::Store)
        }
    }
    fn notify(&self, locked: bool) {
        // Only the push path calls this, and it passes the state the server just
        // returned. No local comparison decides whether a notification appears.
        let _ = self.call(|env, o| {
            env.call_method(o, "notifyLock", "(Z)V", &[JValue::Bool(u8::from(locked))])
                .map(|_| ())
        });
    }
    fn apply_phone_policy(
        &self,
        packages: &BTreeSet<String>,
        open: &BTreeSet<String>,
    ) -> Result<Option<&'static str>, String> {
        crate::alog!("apply: {} packages wanted", packages.len());
        // The Shizuku service is the only way to apply. Without it nothing is
        // suspended, and the screen says so instead of pretending.
        let applied = self.apply_via_service(packages, open);
        crate::alog!(
            "apply: service path -> {}",
            match &applied {
                Ok(None) => "applied and confirmed".to_string(),
                Ok(Some(reason)) => format!("unconfirmed: {reason}"),
                Err(error) => format!("failed: {error}"),
            }
        );
        applied
    }
    fn reconcile_phone(
        &self,
        state: &LockState,
        open: &BTreeSet<String>,
    ) -> Result<(), String> {
        // 집행은 Rust가 직접 하고, 알람·알림은 이 경로에 없다. 알림은 푸시를 받은
        // 작업이 서버 응답으로 만들고, 기기 상태를 다시 읽어 확인하는 것도 여기다.
        let store = self.apply_phone_policy(&state.packages, open)?;
        store.map_or(Ok(()), |reason| Err(reason.to_string()))
    }
    fn write_health_records(&self, records: &[crate::model::HealthRecord]) -> Result<(), String> {
        // 기록은 앱이 만들지 않는다. 서버가 준 것을 그대로 넘기고, 중복은
        // Health Connect가 레코드 id로 걸러낸다.
        let json = serde_json::to_string(records)
            .map_err(|_| "기록을 직렬화하지 못했다".to_string())?;
        let code = self
            .call(|env, o| {
                let value = env.new_string(&json)?;
                env.call_method(
                    o,
                    "writeHealthRecords",
                    "(Ljava/lang/String;)I",
                    &[JValue::Object(&value)],
                )?
                .i()
            })
            .map_err(|_| "Health Connect 호출이 실패했다".to_string())?;
        match code {
            0 => Ok(()),
            1 => Err("Health Connect 권한이 없다".to_string()),
            2 => Err("이 기기에서 Health Connect를 쓸 수 없다".to_string()),
            _ => Err("Health Connect 쓰기가 실패했다".to_string()),
        }
    }
    fn register_home(&self, id: &str) -> Result<(), Error> {
        self.put("registerHome", id)
    }
    fn has_home(&self) -> bool {
        self.bool("hasHome")
    }
    fn shizuku_connected(&self) -> Option<bool> {
        // 셸 서비스가 지금 붙어 있는지만 묻는다. 붙이려 시도하지 않으므로
        // 설정 화면을 열었다고 권한 창이 뜨지 않는다.
        self.static_bool("dev.rycont.outerlock.ShellBridge", "connected")
    }
    fn current_home(&self, id: &str) -> bool {
        self.put("currentHome", id).is_ok()
    }
    fn owner_paired(&self) -> bool {
        self.bool("ownerPaired")
    }
}

type AuthCallback = (String, Sender<Command>);
static AUTH_CALLBACK: Mutex<Option<AuthCallback>> = Mutex::new(None);

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_rycont_outerlock_OuterlockActivity_nativePasskeyResult(
    mut env: JNIEnv<'_>,
    _class: JObject<'_>,
    flow: JString<'_>,
    assertion: JString<'_>,
    cancelled: jboolean,
) {
    let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let Ok(flow) = env.get_string(&flow) else {
            return;
        };
        let flow: String = flow.into();
        if !passkey::valid_flow_id(&flow) {
            return;
        }
        let command = if assertion.is_null() {
            Command::AuthAborted(flow.clone(), cancelled != JNI_FALSE)
        } else {
            let Ok(assertion) = env.get_string(&assertion) else {
                return;
            };
            let assertion: String = assertion.into();
            let Ok(result) = BrowserResult::native(flow.clone(), &assertion) else {
                return;
            };
            Command::AuthResult(result)
        };
        let Ok(mut target) = AUTH_CALLBACK.lock() else {
            return;
        };
        if target.as_ref().is_some_and(|(current, _)| current == &flow)
            && let Some((_, tx)) = target.take()
        {
            let _ = tx.send(command);
        }
    }));
}

#[unsafe(no_mangle)]
pub extern "C" fn outerlock_runtime_abi() -> u32 {
    1
}

#[unsafe(no_mangle)]
fn android_main(app: slint::android::AndroidApp) {
    let phone = (|| -> Result<Phone, Error> {
        // The platform owns the Activity reference. Copy it to a separately owned services GlobalRef.
        let vm = unsafe { JavaVM::from_raw(app.vm_as_ptr().cast()) }.map_err(|_| Error::Store)?;
        let mut env = vm.attach_current_thread().map_err(|_| Error::Store)?;
        let activity = unsafe { JObject::from_raw(app.activity_as_ptr().cast()) };
        let services = env
            .call_method(
                &activity,
                "services",
                "()Ldev/rycont/outerlock/PhoneServices;",
                &[],
            )
            .and_then(|v| v.l())
            .map_err(|_| Error::Store)?;
        Phone::from_java(&mut env, &services)
    })();
    let Ok(phone) = phone else {
        return;
    };
    if slint::android::init(app).is_err() {
        return;
    }
    let _ = phone.call(|env, o| {
        env.call_method(o, "requestNotifications", "()V", &[])?;
        // 식단·음주 기록은 Health Connect 권한이 있어야 넘어간다. 첫 실행에서
        // 한 번 물어보고, 그 뒤로는 헬스커넥트 화면에서 관리한다.
        env.call_method(o, "requestHealthPermissions", "()V", &[])?;
        Ok(())
    });
    let _ = crate::window(Arc::new(phone));
    if let Ok(mut target) = AUTH_CALLBACK.lock() {
        *target = None;
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_rycont_outerlock_OuterlockJobs_runNative(
    mut env: JNIEnv<'_>,
    _class: JObject<'_>,
    services: JObject<'_>,
    work: jint,
) -> jboolean {
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let phone = Phone::from_java(&mut env, &services)?;
        crate::controller::phone_background(&phone, work)
    }));
    crate::alog!("work {} -> {:?}", work, result.as_ref().map(|r| r.is_ok()));
    if matches!(result, Ok(Ok(()))) {
        JNI_TRUE
    } else {
        JNI_FALSE
    }
}

#[unsafe(no_mangle)]
pub extern "system" fn Java_dev_rycont_outerlock_HomeReceiver_runArrival(
    mut env: JNIEnv<'_>,
    _class: JObject<'_>,
    services: JObject<'_>,
    generation: JString<'_>,
) -> jboolean {
    let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        let id: String = env
            .get_string(&generation)
            .map_err(|_| Error::Store)?
            .into();
        let phone = Phone::from_java(&mut env, &services)?;
        crate::controller::phone_home_arrival(&phone, &id)
    }));
    if matches!(result, Ok(Ok(()))) {
        JNI_TRUE
    } else {
        JNI_FALSE
    }
}

impl Phone {
    /// 서비스 경로. 서비스가 붙지 않았으면 None.
    fn apply_via_service(
        &self,
        packages: &BTreeSet<String>,
        open: &BTreeSet<String>,
    ) -> Result<Option<&'static str>, String> {
        use crate::android::shizuku::service::Request;
        // The server's whole catalog is the set that can be down: what must be
        // locked now plus what the open window covers. Reading those per package
        // needs no device-wide listing, which some versions do not offer.
        let mut asked: Vec<String> = crate::lock_plan::apply_scope(packages, open);
        if !asked.iter().any(|name| name == crate::lock_plan::PLAY_STORE) {
            asked.push(crate::lock_plan::PLAY_STORE.to_string());
        }
        let state = self.service_reply(&Request::State { packages: asked.clone() })?;
        if !state.ok {
            return Err(state
                .error
                .unwrap_or_else(|| crate::android::shizuku::APPLY_FAILED.to_string()));
        }
        let own = self.service_own_package();
        // The server's list can name apps this device does not have. Skip them
        // instead of asking the package manager to suspend something absent.
        let installed: BTreeSet<String> = state
            .packages
            .iter()
            .filter(|entry| entry.installed)
            .map(|entry| entry.name.clone())
            .collect();
        let suspended: BTreeSet<String> = state
            .packages
            .iter()
            .filter(|entry| entry.installed && entry.suspended)
            .map(|entry| entry.name.clone())
            .collect();
        let (mut suspend, mut unsuspend) =
            crate::lock_plan::plan(packages, &suspended, own.as_deref());
        crate::lock_plan::retain_installed(&mut suspend, &installed);
        crate::lock_plan::retain_installed(&mut unsuspend, &installed);
        crate::alog!(
            "apply: service state asked={} installed={} suspended={}",
            state.packages.len(),
            installed.len(),
            suspended.len()
        );
        let mut failed: Vec<String> = Vec::new();
        if !suspend.is_empty() {
            let reply = self.service_reply(&Request::Suspend { packages: suspend.clone() })?;
            if !reply.ok {
                return Err(reply.error.unwrap_or_else(|| crate::android::shizuku::APPLY_FAILED.into()));
            }
            failed.extend(reply.refused);
        }
        if !unsuspend.is_empty() {
            let reply = self.service_reply(&Request::Unsuspend { packages: unsuspend.clone() })?;
            if !reply.ok {
                return Err(reply.error.unwrap_or_else(|| crate::android::shizuku::APPLY_FAILED.into()));
            }
            failed.extend(reply.refused);
        }
        // 스토어: 목록에 있으면 끄고, 없으면 서스펜드와 비활성을 모두 되돌린다.
        if let Some(store) = state
            .packages
            .iter()
            .find(|entry| entry.name == crate::lock_plan::PLAY_STORE)
        {
            if store.installed {
                let wanted = packages.contains(crate::lock_plan::PLAY_STORE);
                let mut commands = Vec::new();
                if wanted {
                    if !store.suspended && store.enabled != 3 {
                        commands.push(Request::SetEnabled {
                            package: crate::lock_plan::PLAY_STORE.to_string(),
                            state: 3,
                        });
                    }
                } else {
                    if store.suspended {
                        commands.push(Request::Unsuspend {
                            packages: vec![crate::lock_plan::PLAY_STORE.to_string()],
                        });
                    }
                    if matches!(store.enabled, 2 | 3) {
                        commands.push(Request::SetEnabled {
                            package: crate::lock_plan::PLAY_STORE.to_string(),
                            state: 1,
                        });
                    }
                }
                let mut store_failed = false;
                for command in commands {
                    match self.service_reply(&command) {
                        Ok(reply) if reply.ok => {}
                        _ => store_failed = true,
                    }
                }
                if store_failed {
                    return Ok(Some(crate::android::shizuku::STORE_FAILED));
                }
            }
        }
        // The device decides whether the apply worked, so it is re-read every
        // time, whether or not the plan had anything to change. An apply that
        // released nothing while reporting success is the failure this catches:
        // the earlier version skipped this check when the plan came out empty,
        // which is exactly what a misread state produces.
        let after = self.service_reply(&Request::State { packages: asked })?;
        if !after.ok {
            return Err(after
                .error
                .unwrap_or_else(|| crate::android::shizuku::APPLY_FAILED.to_string()));
        }
        let now_suspended: BTreeSet<String> = after
            .packages
            .iter()
            .filter(|entry| entry.installed && entry.suspended)
            .map(|entry| entry.name.clone())
            .collect();
        // The store is enforced by its enabled state, not by suspension.
        let wanted: BTreeSet<String> = packages
            .iter()
            .filter(|name| installed.contains(*name))
            .filter(|name| *name != crate::lock_plan::PLAY_STORE)
            .cloned()
            .collect();
        // A package the package manager refuses must not fail the rest: they are
        // already applied, and the refusal is reported on its own.
        let wrong = wanted
            .iter()
            .any(|name| !failed.contains(name) && !now_suspended.contains(name))
            || now_suspended
                .iter()
                .any(|name| !failed.contains(name) && !wanted.contains(name));
        if wrong {
            crate::alog!(
                "apply: state disagrees wanted={} suspended={}",
                wanted.len(),
                now_suspended.len()
            );
            return Err(crate::android::shizuku::APPLY_FAILED.to_string());
        }
        if let Some(store) = after
            .packages
            .iter()
            .find(|entry| entry.name == crate::lock_plan::PLAY_STORE)
            && store.installed
        {
            let wanted = packages.contains(crate::lock_plan::PLAY_STORE);
            let agrees = if wanted {
                store.suspended || store.enabled == 3
            } else {
                !store.suspended && store.enabled != 3
            };
            if !agrees {
                crate::alog!(
                    "apply: store disagrees wanted={} suspended={} enabled={}",
                    wanted,
                    store.suspended,
                    store.enabled
                );
                return Ok(Some(crate::android::shizuku::STORE_FAILED));
            }
        }
        if !failed.is_empty() {
            crate::alog!("apply: refused {}", failed.join(","));
        }
        let _ = super::shizuku::service::own_package;
        Ok(None)
    }

    /// The service call, with the reason it failed kept: without a fallback the
    /// message is the only thing that says why nothing was applied.
    fn service_reply(
        &self,
        request: &crate::android::shizuku::service::Request,
    ) -> Result<crate::android::shizuku::service::Reply, String> {
        let mut reason: Option<String> = None;
        let reply = self.call(|env, services| {
            let loader = app_loader(env, services)?;
            crate::android::shizuku::service::call(env, loader.as_obj(), request).map_err(|error| {
                reason = Some(error);
                jni::errors::Error::JniCall(jni::errors::JniError::Unknown)
            })
        });
        match reply {
            Ok(reply) => Ok(reply),
            Err(_) => Err(reason
                .unwrap_or_else(|| crate::android::shizuku::APPLY_FAILED.to_string())),
        }
    }

    fn service_own_package(&self) -> Option<String> {
        self.call(|env, services| {
            let loader = app_loader(env, services)?;
            Ok(crate::android::shizuku::service::own_package(env, loader.as_obj()))
        })
        .ok()
        .flatten()
    }
}
