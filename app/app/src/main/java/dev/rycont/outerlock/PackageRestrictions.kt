package dev.rycont.outerlock

import android.content.Context
import android.content.pm.PackageManager
import android.os.IBinder
import android.util.Log
import rikka.shizuku.Shizuku
import rikka.shizuku.ShizukuBinderWrapper
import rikka.shizuku.SystemServiceHelper

/** Applies only the device effects of a freshly accepted server list. */
internal class PackageRestrictions(context: Context) {
    private val app = context.applicationContext

    fun apply(packages: Set<String>): String {
        if (!Shizuku.pingBinder()) {
            Notify.onShizukuStuck(app)
            return "Shizuku 꺼짐 — 적용 미확인"
        }
        if (Shizuku.checkSelfPermission() != PackageManager.PERMISSION_GRANTED) return "Shizuku 권한 대기(앱을 열어 허용)"
        // Try each independently; an ordinary package failure must not skip the store.
        val store = runCatching { applyStore(PLAY_STORE in packages) }.getOrElse { "스토어 적용 실패" }
        val apps = runCatching { applySuspensions(packages - PLAY_STORE) }.getOrElse { "앱 적용 실패" }
        return listOf(store, apps).filter(String::isNotBlank).joinToString(" · ")
    }

    private fun applyStore(disabled: Boolean): String {
        val old = readEnabledState(PLAY_STORE) ?: return "스토어 상태 확인 실패"
        if (disabled) {
            if (old != PackageManager.COMPONENT_ENABLED_STATE_DISABLED_USER) setEnabledUser(PLAY_STORE, true)
            return if (readEnabledState(PLAY_STORE) == PackageManager.COMPONENT_ENABLED_STATE_DISABLED_USER) "" else "스토어 비활성화 실패"
        }
        if (!storeUsable()) setEnabledUser(PLAY_STORE, false)
        return if (storeUsable()) "" else "스토어 활성화 실패"
    }

    fun storeUsable(): Boolean = observePackageState(setOf(PLAY_STORE))?.get(PLAY_STORE) == SelectedScope.Obs.USABLE

    private fun applySuspensions(desired: Set<String>): String {
        // Android's shell UID is shared by other tools. Only release entries this app may have suspended.
        val managed = Prefs.shizukuSuspended(app).toSet() - PLAY_STORE
        val release = managed - desired
        val observed = observePackageState(desired + release) ?: return "앱 상태 확인 실패"
        val acquire = desired.filter { observed[it] != SelectedScope.Obs.ABSENT && (it !in managed || observed[it] != SelectedScope.Obs.RESTRICTED) }
        val upperBound = managed + acquire
        if (upperBound != managed && !Prefs.setShizukuSuspended(app, upperBound.sorted())) return "앱 적용 보류 · 기록 실패"
        val failedAcquire = setSuspended(acquire, true).toSet()
        val failedRelease = setSuspended(release.filter { observed[it] != SelectedScope.Obs.ABSENT }, false).toSet()
        val after = observePackageState(desired + release) ?: return "앱 적용 상태 확인 실패"
        val residual = release.filter { it in failedRelease || after[it] !in setOf(SelectedScope.Obs.ABSENT, SelectedScope.Obs.USABLE) }
        val refusal = desired.filter { it in failedAcquire || after[it] !in setOf(SelectedScope.Obs.ABSENT, SelectedScope.Obs.RESTRICTED) }
        val remaining = (upperBound intersect desired).filter { after[it] != SelectedScope.Obs.ABSENT } + residual
        if (remaining.toSet() != upperBound && !Prefs.setShizukuSuspended(app, remaining.sorted())) return "앱 적용 상태 기록 실패"
        Prefs.setShizukuRefused(app, refusal)
        return if (refusal.isEmpty() && residual.isEmpty()) "" else "앱 적용 미일치 ${refusal.size + residual.size}개"
    }

    /** Read-only per-package observation limited to ordinary Android user 0.
     * Caller supplies only managed ledger members.
     * Not-installed = getApplicationInfo returned null for user 0; every failure is QUERY_ERROR. Adapter compiled separately; actual read-only API facts verified on user0. */
    private fun observePackageState(pkgs:Set<String>):Map<String,SelectedScope.Obs>? {
        if(!Shizuku.pingBinder() || Shizuku.checkSelfPermission()!=PackageManager.PERMISSION_GRANTED)return null
        val pm=runCatching{pmInterface()}.getOrNull() ?: return null
        val ms=pm.javaClass.methods
        // Positive existence: IPackageManager.getApplicationInfo(String, flags, userId) returns null when the package is not
        // installed for that user. Flags are long on API 33+ and int before; choose by the actual parameter types. Never
        // by exception type. Wrong shape or any throw = lookup failure (null) = QUERY_ERROR.
        val info=ms.firstOrNull { it.name=="getApplicationInfo" && it.parameterTypes.size==3 && it.parameterTypes[0]==String::class.java && it.parameterTypes[2]==Integer.TYPE &&
            (it.parameterTypes[1]==java.lang.Long.TYPE || it.parameterTypes[1]==Integer.TYPE) }
        val suspended=ms.firstOrNull { it.name=="isPackageSuspendedForUser" && it.parameterTypes.contentEquals(arrayOf(String::class.java,Integer.TYPE)) }
        val enabled=ms.firstOrNull { it.name=="getApplicationEnabledSetting" && it.parameterTypes.contentEquals(arrayOf(String::class.java,Integer.TYPE)) }
        return pkgs.associateWith { pkg ->
            // flags=0 means installed for user0 only, no MATCH_UNINSTALLED_PACKAGES.
            val lookup=runCatching {
                val m=info ?: error("application-info method missing")
                val flags:Any=if(m.parameterTypes[1]==java.lang.Long.TYPE)0L else 0
                m.invoke(pm,pkg,flags,0) as android.content.pm.ApplicationInfo?
            }
            if(lookup.isFailure) return@associateWith SelectedScope.Obs.QUERY_ERROR
            val ai=lookup.getOrNull() ?: return@associateWith SelectedScope.Obs.ABSENT
            if(ai.flags and android.content.pm.ApplicationInfo.FLAG_INSTALLED == 0) return@associateWith SelectedScope.Obs.ABSENT
            SelectedScope.classify(true,
                runCatching{ suspended?.invoke(pm,pkg,0) as? Boolean }.getOrNull(),
                runCatching{ enabled?.invoke(pm,pkg,0) as? Int }.getOrNull(), ai.enabled, pkg == PLAY_STORE)
        }
    }

    /** 현재 enabled 상태를 읽는다. 읽기 실패는 null — 호출부는 보수적으로 다룬다. */
    private fun readEnabledState(pkg: String): Int? = runCatching {
        val pm = pmInterface()
        val m = pm.javaClass.methods.first { it.name == "getApplicationEnabledSetting" }
        (m.invoke(pm, pkg, 0) as Int)
    }.getOrNull()

    /**
     * IPackageManager.setApplicationEnabledSetting(String,int,int,int,String)를 Shizuku
     * 바인더로 부른다. shell은 전체 패키지의 ENABLED↔DISABLED_USER 전환만 허용된다
     * (AOSP PackageManagerService). 거부(protected package 등)는 SecurityException으로 온다.
     * [disabled]=true면 DISABLED_USER, false면 ENABLED.
     */
    private fun setEnabledUser(pkg: String, disabled: Boolean) =
        setEnabledUserExact(pkg, if (disabled) PackageManager.COMPONENT_ENABLED_STATE_DISABLED_USER else PackageManager.COMPONENT_ENABLED_STATE_ENABLED)

    private fun setEnabledUserExact(pkg: String, state: Int) {
        val pm = pmInterface()
        val m = pm.javaClass.methods.first { it.name == "setApplicationEnabledSetting" }
        m.invoke(pm, pkg, state, 0, 0, "com.android.shell")
    }

    /**
     * IPackageManager를 Shizuku 바인더로 얻는다(숨은 API라 리플렉션).
     * 앱 프로세스의 hidden-API 정책은 프레임워크 클래스의 리플렉션 결과 자체를 비우므로
     * 우리 프로세스 한정 exemption을 둔다(LSPosed HiddenApiBypass — Hail 등 Shizuku 앱들의
     * 표준 경로. 시스템 전역 정책 변경이 아니라 이 프로세스의 리플렉션 필터만 해제한다).
     * 실제 권한은 Shizuku 바인더가 shell 신원으로 집행한다.
     */
    @Volatile private var reflectionReady = false

    private fun pmInterface(): Any {
        if (!reflectionReady) {
            org.lsposed.hiddenapibypass.HiddenApiBypass.addHiddenApiExemptions("Landroid/content/pm/")
            reflectionReady = true
        }
        val binder: IBinder = ShizukuBinderWrapper(SystemServiceHelper.getSystemService("package"))
        val stub = Class.forName("android.content.pm.IPackageManager\$Stub")
        return requireNotNull(stub.getMethod("asInterface", IBinder::class.java).invoke(null, binder))
    }

    private fun setSuspended(packages: List<String>, suspended: Boolean): List<String> {
        if (packages.isEmpty()) return emptyList()
        val pm = pmInterface()
        // SDK 37(Android 17)부터 setPackagesSuspended는 setPackagesSuspendedAsUser로 바뀌었다
        // (AOSP IPackageManager.aidl main 브랜치 확인). 둘 다 받는다.
        val m = pm.javaClass.methods.firstOrNull {
            it.name == "setPackagesSuspended" || it.name == "setPackagesSuspendedAsUser"
        } ?: throw IllegalStateException("setPackagesSuspended(AsUser) 없음")
        val args = m.parameterTypes.map { t ->
            when {
                t == java.lang.Boolean.TYPE -> suspended
                t == Integer.TYPE -> 0
                t.isArray && t.componentType == String::class.java -> packages.toTypedArray()
                t == String::class.java -> "com.android.shell"
                else -> null
            }
        }.toTypedArray()
        // 반환값은 "적용 거부된 패키지" 목록(보안폴더 전용/시스템 보호 등). 거부는 예외가
        // 아니라 값으로 오므로 호출부로 돌려준다 — 조용한 적용 공백을 만들지 않는다.
        @Suppress("UNCHECKED_CAST")
        val refused = (m.invoke(pm, *args) as? Array<String>)?.toList().orEmpty()
        if (refused.isNotEmpty())
            Log.w("OuterlockGate", "ShizukuGate: ${if (suspended) "suspend" else "unsuspend"} 거부 ${refused.size}개: ${refused.joinToString(",")}")
        return refused
    }

}
