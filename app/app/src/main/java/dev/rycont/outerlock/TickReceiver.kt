package dev.rycont.outerlock

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.SystemClock
import android.util.Log

/**
 * 알람과 부팅 완료를 받아 LockService를 깨운다.
 *
 * 매니페스트 리시버는 bindService를 못 하므로(ReceiverRestrictedContext) 실제 일은 서비스가 한다.
 * 알람 브로드캐스트가 일반 서비스 시작을 허용하는지는 문서로 확인되지 않았다. 그래서 거부될 수 있다고 보고 방어한다.
 */
class TickReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent?) {
        if(intent?.action==Intent.ACTION_BOOT_COMPLETED || intent?.action==Intent.ACTION_MY_PACKAGE_REPLACED) {
            // addGeofences is async; no coordinate inference or permission prompt.
            // An uncertain registration is kept pending and cannot emit authority.
            HomeGeofencing(context.applicationContext).reregister()
        }
        schedule(context)
        // 일정은 먼저 잡았다. 시작이 거부되면(백그라운드 서비스 시작 제한) 예외로 프로세스가 죽지 않게
        // 막고 로그만 남긴다. 거부된 일이 대신 실행되지는 않는다 — 다음 틱이나 앱 실행에서 다시 시도될 뿐이며
        // 그 복구는 검증되지 않았다.
        runCatching { context.startService(Intent(context, LockService::class.java)) }
            .onFailure { Log.w("OuterlockTick", "LockService 시작 거부/실패(action=${intent?.action})", it) }
        // 실시간 힌트 링크도 살린다. 이미 떠 있으면 no-op, 백그라운드 시작이 막히면
        // 다음 앱 실행 때 MainActivity가 다시 띄운다(폴링은 어차피 동작).
        // 부팅 완료 브로드캐스트에서는 dataSync 전면 서비스를 시작할 수 없다(Android 15, targetSdk 35+ 문서).
        // 여기서는 건너뛰고 다음 틱(3분 폴링)이나 앱 실행 때 다시 시도한다. 링크는 폴링의 추가 경로다.
        if (intent?.action != Intent.ACTION_BOOT_COMPLETED) PhoneLink.start(context)
    }

    companion object {
        const val ACTION_TICK = "dev.rycont.outerlock.TICK"

        /**
         * 폴링 간격. 잠금/해제 반응 속도의 하한이자 START_FOCUS 갱신 주기다.
         *
         * 3분은 폰을 쓰고 있을 때의 숫자다. Doze에 들어가면 setAndAllowWhileIdle의 하한이 약 9분이라
         * 여기서 뭘 적든 그보다 자주는 못 깨어난다. 그래도 상관없는 게, Doze는 폰을 안 보고 있을 때고
         * 잠금이 급한 건 보고 있을 때다. Doze까지 뚫으려면 FCM 고우선순위 푸시밖에 답이 없다.
         */
        const val INTERVAL_MS = 3 * 60 * 1000L

        /** 다음 틱 예약. setAndAllowWhileIdle이라 Doze 중에도 (약 9분 하한으로) 깨어난다. */
        fun schedule(context: Context) {
            val am = context.getSystemService(Context.ALARM_SERVICE) as? AlarmManager ?: return
            am.setAndAllowWhileIdle(
                AlarmManager.ELAPSED_REALTIME_WAKEUP,
                SystemClock.elapsedRealtime() + INTERVAL_MS,
                pendingIntent(context)
            )
        }

        private fun pendingIntent(context: Context): PendingIntent {
            val intent = Intent(context, TickReceiver::class.java).setAction(ACTION_TICK)
            return PendingIntent.getBroadcast(
                context, 0, intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
        }
    }
}
