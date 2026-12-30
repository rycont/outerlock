package dev.rycont.outerlock

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import javax.net.ssl.HttpsURLConnection

/** Public SSE is a doorbell; the three-minute poll is independent. */
class PhoneLink : Service() {
    private val stream = Executors.newSingleThreadExecutor()
    private val apply = Executors.newSingleThreadExecutor()
    private val started = AtomicBoolean(false)
    private val pending = AtomicBoolean(false)
    private val running = AtomicBoolean(false)
    @Volatile private var connection: HttpsURLConnection? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val note = foregroundNotification()
        // 시스템이 이 시점의 전면 서비스 시작을 거부하면 앱이 죽지 않게 하고 이번 시도만 접는다.
        // 링크 복구는 다음 틱/앱 실행의 PhoneLink.start가 맡는다(여기서 재시도 정책을 새로 두지 않는다).
        try {
            if (Build.VERSION.SDK_INT >= 34) {
                startForeground(ID, note, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
            } else {
                startForeground(ID, note)
            }
        } catch (e: Exception) {
            if (Build.VERSION.SDK_INT >= 31 &&
                e is android.app.ForegroundServiceStartNotAllowedException) {
                android.util.Log.w("PhoneLink", "foreground start not allowed; link skipped this attempt")
                stopSelf()
                return START_NOT_STICKY
            }
            throw e
        }
        startStream()
        return START_STICKY
    }

    private fun startStream() {
        if (!started.compareAndSet(false, true)) return
        stream.execute {
            var backoff = 5_000L
            while (!Thread.currentThread().isInterrupted && started.get()) {
                var retryAfterMs = 0L
                val conn = runCatching { PublicLockEvents.open() }.getOrNull()
                if (conn != null) {
                    connection = conn
                    try {
                        retryAfterMs = PublicLockEvents.retryAfterMs(conn) ?: 0L
                        if (started.get() && PublicLockEvents.valid(conn)) {
                            conn.inputStream.buffered().use { input ->
                                PublicLockEvents.consume(input, onHeartbeat = { backoff = 5_000L }) { hint() }
                            }
                        }
                    } catch (_: Exception) {
                        // The reconnect loop and existing periodic poll are independent.
                    } finally { connection = null; conn.disconnect() }
                }
                try { Thread.sleep(maxOf(backoff, retryAfterMs)) } catch (_: InterruptedException) { return@execute }
                backoff = (backoff * 2).coerceAtMost(300_000L)
            }
        }
    }

    private fun hint() {
        if (!started.get()) return
        pending.set(true)
        if (!running.compareAndSet(false, true)) return
        runCatching {
            apply.execute {
                try {
                    while (started.get() && pending.getAndSet(false)) runCatching {
                        if (Tick.runRecheck(this).playAbsentFromPolicy) Update.onPlayReleaseHint(this)
                    }
                } finally {
                    running.set(false)
                    if (pending.get()) hint()
                }
            }
        }.onFailure { running.set(false) }
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        android.util.Log.w("PhoneLink", "foreground service timeout type=$fgsType; stopping")
        stopSelf()
    }

    override fun onDestroy() {
        started.set(false)
        val active = connection
        stream.shutdownNow()
        apply.shutdownNow()
        // Disconnect away from the Android main thread.
        if (active != null) Thread { runCatching { active.disconnect() } }.apply { isDaemon = true }.start()
        super.onDestroy()
    }

    private fun foregroundNotification(): Notification {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        nm.createNotificationChannel(NotificationChannel(CHANNEL, "실시간 연결", NotificationManager.IMPORTANCE_MIN))
        return Notification.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_unlock)
            .setContentTitle("Outerlock 실시간 연결 중")
            .setOngoing(true)
            .build()
    }

    companion object {
        private const val CHANNEL = "link"
        private const val ID = 3

        /** 이미 떠 있으면 no-op. 백그라운드 시작 제한에 걸려도 죽지 않고 다음 기회에 다시 시도한다. */
        fun start(context: Context) {
            runCatching { context.startForegroundService(Intent(context, PhoneLink::class.java)) }
        }
    }
}
