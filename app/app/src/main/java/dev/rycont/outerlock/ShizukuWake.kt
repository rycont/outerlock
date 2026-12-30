package dev.rycont.outerlock

import android.content.Context

/** Shizuku 서버가 (재)시작돼 바인더가 들어오면 다음 틱을 기다리지 않고 즉시 한 번 집행한다(자가 치유). */
internal object ShizukuWake {
    @Volatile private var hooked = false
    private val executor = java.util.concurrent.Executors.newSingleThreadExecutor()

    fun attach(context: Context) {
        if (hooked) return
        hooked = true
        val app = context.applicationContext
        runCatching {
            rikka.shizuku.Shizuku.addBinderReceivedListenerSticky {
                executor.execute { runCatching { android.util.Log.i("OuterlockPolicy", "Shizuku 바인더 수신 → 즉시 집행"); Tick.run(app) } }
            }
        }.onFailure { hooked = false }
    }
}
