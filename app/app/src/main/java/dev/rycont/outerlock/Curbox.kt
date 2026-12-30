package dev.rycont.outerlock

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.os.Bundle
import android.os.IBinder
import neth.iecal.curbox.api.ICurboxApi
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * Curbox AIDL 서비스에 붙고 떨어지는 것만 담당한다.
 *
 * STOP_FOCUS를 노출한다. 서버 해제 시 즉시 포커스를 끄는 용도다.
 * 주의: Curbox의 API 경로에는 설정 변경 숙려기간 검사가 없어서,
 * 원격 해제 능력을 가진 브리지는 그 하루짜리 대기 장치를 통째로 무력화한다.
 * 즉 서버가 풀리면 폰도 바로 풀린다. 이게 싫으면 STOP 호출을 빼고
 * 슬라이스 만료 방식으로 되돌리면 된다.
 *
 * 바인더 호출은 Curbox가 설정을 쓰는 동안 잠깐 블록될 수 있으므로 메인 스레드에서 부르면 안 된다.
 */
class Curbox private constructor(context: Context) : AutoCloseable {

    private val context = context.applicationContext
    private val connected = CountDownLatch(1)
    @Volatile private var api: ICurboxApi? = null
    private var bound = false

    private val connection = object : ServiceConnection {
        override fun onServiceConnected(name: ComponentName?, service: IBinder?) {
            api = ICurboxApi.Stub.asInterface(service)
            connected.countDown()
        }
        override fun onServiceDisconnected(name: ComponentName?) {
            api = null
        }
    }

    val isGranted: Boolean
        get() = runCatching { api?.isGranted == true }.getOrDefault(false)

    fun list(kind: String): String? = runCatching { api?.list(kind) }.getOrNull()

    fun query(state: String): String? = runCatching { api?.query(state) }.getOrNull()

    /** 포커스를 minutes 분 건다. Curbox는 매번 now+minutes로 덮어쓰므로 재호출이 곧 갱신이다. */
    fun startFocus(groupId: String, minutes: Int): String = runCatching {
        val args = Bundle().apply {
            putString("target", groupId)
            putInt("minutes", minutes.coerceAtLeast(1))
        }
        api?.execute("START_FOCUS", args) ?: "FAILED"
    }.getOrDefault("FAILED")

    /** 걸린 포커스를 즉시 끈다. 서버 해제 시 호출한다. */
    fun stopFocus(): String = runCatching {
        api?.execute("STOP_FOCUS", Bundle()) ?: "FAILED"
    }.getOrDefault("FAILED")

    /** Curbox API 계약 버전. v7부터 SAVE_FOCUS_GROUP이 있다. */
    fun apiVersion(): Int = runCatching { api?.apiVersion() ?: -1 }.getOrDefault(-1)

    /**
     * 포커스 그룹을 덮어쓴다(v7+). Curbox는 보낸 필드만 갱신하므로(공식 문서/소스),
     * websites를 null로 넘기면 사이트 목록은 보존된다. name/blockMode/exitable은 항상 생략해 보존한다.
     */
    fun saveFocusGroup(groupId: String, apps: List<String>, websites: List<String>?): String = runCatching {
        val args = Bundle().apply {
            putString("target", groupId)
            putStringArrayList("apps", ArrayList(apps))
            if (websites != null) putStringArrayList("websites", ArrayList(websites))
        }
        api?.execute("SAVE_FOCUS_GROUP", args) ?: "FAILED"
    }.getOrDefault("FAILED")

    override fun close() {
        if (bound) {
            runCatching { context.unbindService(connection) }
            bound = false
        }
        api = null
    }

    companion object {
        const val BIND_ACTION = "neth.iecal.curbox.api.BIND"
        const val PERMISSION_ACTION = "neth.iecal.curbox.api.REQUEST_PERMISSION"

        /** Curbox 패키지명. 디버그 빌드는 id가 달라서 하드코딩하지 않고 런타임에 찾는다. */
        fun resolvePackage(context: Context): String? =
            context.packageManager.resolveService(Intent(BIND_ACTION), 0)?.serviceInfo?.packageName

        /** 연결될 때까지 최대 timeoutMs 기다린다. 실패하면 null. 반드시 백그라운드 스레드에서. */
        fun connect(context: Context, timeoutMs: Long = 5_000): Curbox? {
            val pkg = resolvePackage(context) ?: return null
            val curbox = Curbox(context)
            val intent = Intent(BIND_ACTION).setPackage(pkg)
            curbox.bound = curbox.context.bindService(intent, curbox.connection, Context.BIND_AUTO_CREATE)
            if (!curbox.bound) return null

            val ok = runCatching { curbox.connected.await(timeoutMs, TimeUnit.MILLISECONDS) }
                .getOrDefault(false)
            if (!ok) {
                curbox.close()
                return null
            }
            return curbox
        }
    }
}
