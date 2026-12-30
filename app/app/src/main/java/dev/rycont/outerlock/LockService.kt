package dev.rycont.outerlock

import android.app.Service
import android.content.Intent
import android.os.IBinder

/**
 * 틱 한 번을 실행하고 스스로 멈춘다. 상주하지 않는다.
 *
 * 놓친 틱은 치명적이지 않다. Curbox 포커스는 절대 종료 시각을 갖고, 다음에 성공한 틱이 다시 건다.
 * 그동안 폰이 열려 있는 건 fail-open 정책 그대로다.
 */
class LockService : Service() {

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        Thread {
            ShizukuWake.attach(this)
            val result = runCatching { Tick.runRecheck(this) }.getOrElse { Tick.Result("오류: ${it.javaClass.simpleName}", "적용 실패") }
            Prefs.setLastResult(this, "${timestamp()} ${result.details}")
            runCatching { Update.checkThrottled(this, result.playAbsentFromPolicy) }
            stopSelf(startId)
        }.start()
        return START_NOT_STICKY
    }

    private fun timestamp(): String =
        android.text.format.DateFormat.format("MM-dd HH:mm", System.currentTimeMillis()).toString()
}

