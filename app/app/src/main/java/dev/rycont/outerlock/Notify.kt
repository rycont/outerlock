package dev.rycont.outerlock

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings

/**
 * 잠김/풀림이 바뀔 때만 알림을 보낸다. 매 틱이 아니라 전이 때만.
 *
 * minSdk가 26이라 채널 분기 없이 Builder(context, 채널)를 바로 쓴다.
 * API 33+에서 권한이 없으면 notify가 조용히 무시된다. 크래시는 안 난다.
 */
object Notify {
    private const val CHANNEL = "state"
    private const val ID = 1

    private const val UPDATE_ID = 3

    private const val UPDATE_CHANNEL = "update"

    /** 새 버전 설치를 시작했다는 진행 알림. 시스템 확인 화면이 곧 뜬다. */
    /**
     * 거래별 알림 id 기준. sessionId(PackageInstaller가 거래마다 새로 부여)에서 유도해
     * 거래 고유성을 갖는다. generation 버킷(20개)은 다른 거래끼리 충돌할 수 있어 폐기.
     */
    fun txNotifBase(sessionId: Int): Int = UPDATE_ID + 100 + (sessionId % 10_000) * 2

    /** 확인 알림의 PendingIntent requestCode. 거래(sessionId)마다 달라야 PI가 섞이지 않는다. */
    fun txConfirmRequestCode(sessionId: Int): Int = 1_000_000 + (sessionId % 10_000)

    // Keep the v70–v73 tag so migration can cancel those exact old notifications.
    private fun confirmNotifTag(sessionId: Int, generation: Long) = "outerlock-tx:$sessionId:$generation"

    fun onUpdateInstalling(context: Context, name: String, sessionId: Int, generation: Long) {
        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        nm.createNotificationChannel(NotificationChannel(UPDATE_CHANNEL, "업데이트", NotificationManager.IMPORTANCE_DEFAULT))
        val n = Notification.Builder(context, UPDATE_CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_unlock)
            .setContentTitle("Outerlock 업데이트")
            .setContentText("$name 설치 준비 중 · 확인 화면이 뜨면 설치를 눌러 주세요")
            .setAutoCancel(true)
            .build()
        // 준비 알림도 거래 태그를 붙인다 — 취소가 session+generation 귀속으로 정확해진다.
        runCatching { nm.notify(confirmNotifTag(sessionId, generation), txNotifBase(sessionId), n) }
    }

    /** System install-confirm UI as a notification: the path that survives background-activity-launch blocking. */
    /**
     * 설치 확인 알림. 탭은 시스템 확인 인텐트를 바로 여는 것이 아니라
     * ConfirmUpdateActivity를 직접 연다(Android 12+ trampoline 금지 대응). 진입 Activity가
     * Android에 남아 있는 설치 세션과 서버/기기의 Play 상태를 다시 확인하므로, 옛 확인 창이
     * 열리지 않는다.
     * 이 설계에서는 PI 무효화를 위해 인텐트를 메모리에 보관할 필요가 없다.
     */
    fun onUpdateConfirm(context: Context, name: String, confirm: Intent?, sessionId: Int, generation: Long) {
        val notifBase = txNotifBase(sessionId)
        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        nm.createNotificationChannel(NotificationChannel(UPDATE_CHANNEL, "업데이트", NotificationManager.IMPORTANCE_DEFAULT))
        val trampoline = Intent(context, ConfirmUpdateActivity::class.java)
            .setAction(Update.ACTION_CONFIRM_UPDATE)
            // PI 정체성은 requestCode(modulo 충돌 가능)+extras가 아니라 filter(action+data)로
            // 세운다 — data에 session+generation을 귀속시켜 거래마다 다른 PI가 된다.
            .setData(android.net.Uri.parse("outerlock://confirm/$sessionId/$generation"))
            .apply { if (confirm != null) putExtra(Intent.EXTRA_INTENT, confirm) }
            .putExtra(Intent.EXTRA_TITLE, name)
            .putExtra(Update.EXTRA_GENERATION, generation)
            .putExtra(Update.EXTRA_SESSION, sessionId)
        val open = PendingIntent.getActivity(
            context, txConfirmRequestCode(sessionId), trampoline,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val n = Notification.Builder(context, UPDATE_CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_unlock)
            .setContentTitle("Outerlock 업데이트")
            .setContentText("$name 설치 확인이 필요해요 · 눌러서 계속")
            .setContentIntent(open)
            // autoCancel=true면 탭 순간 OS가 지워서, 락 경합으로 ConfirmUpdateActivity가
            // 아무것도 못 해도 재탭할 수 없다. 소멸은 명시 경로(결과 기록·stale 판정)뿐이다.
            .setAutoCancel(false)
            .build()
        // id만으로는 sessionId%10000 충돌로 다른 거래의 알림과 섞인다 — session+generation
        // 태그를 붙여 게시 확인(postConfirmVerified)이 정체성까지 검증할 수 있게 한다.
        runCatching { nm.notify(confirmNotifTag(sessionId, generation), notifBase + 1, n) }
    }

    /**
     * 이 거래의 설치 알림(준비/확인)만 지우고, 확인 PendingIntent도 함께 무효화한다
     * (알림 취소만으로는 PI가 살아 있으므로). 결과 알림(onUpdateDone)은 지우지 않는다.
     */
    /**
     * 이 거래(session+generation)의 설치 알림(준비/확인)만 지우고, 확인 PendingIntent도
     * 함께 무효화한다. id는 sessionId%10000 기반이라 modulo 충돌이 있어, 알림은 태그 일치,
     * PI는 data 귀속으로 정확히 이 거래의 것만 대상으로 한다. 결과 알림(onUpdateDone)은 지우지 않는다.
     */
    fun cancelUpdateNotifications(context: Context, sessionId: Int, generation: Long) {
        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        val notifBase = txNotifBase(sessionId)
        val wantTag = confirmNotifTag(sessionId, generation)
        runCatching {
            nm.activeNotifications
                .filter { (it.id == notifBase || it.id == notifBase + 1) && it.tag == wantTag }
                .forEach { nm.cancel(it.tag, it.id) }
        }
        // 중계 PI는 action+data(session+generation 귀속)로 재구성해 이 거래의 것만 무효화한다.
        val trampoline = Intent(context, ConfirmUpdateActivity::class.java)
            .setAction(Update.ACTION_CONFIRM_UPDATE)
            .setData(android.net.Uri.parse("outerlock://confirm/$sessionId/$generation"))
        runCatching {
            PendingIntent.getActivity(
                context, txConfirmRequestCode(sessionId), trampoline,
                PendingIntent.FLAG_NO_CREATE or PendingIntent.FLAG_IMMUTABLE,
            )?.cancel()
        }
    }

    /** 설치 결과. 성공하면 잠시 뒤 앱이 새 버전으로 교체된다. */
    fun onUpdateDone(context: Context, name: String, ok: Boolean, detail: String? = null, pending: Boolean = false) {
        val (title, body) = UpdateDiag.notifyText(name, ok, pending, detail)
        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        nm.createNotificationChannel(NotificationChannel(UPDATE_CHANNEL, "업데이트", NotificationManager.IMPORTANCE_DEFAULT))
        val n = Notification.Builder(context, UPDATE_CHANNEL)
            .setSmallIcon(if (ok) R.drawable.ic_stat_unlock else R.drawable.ic_stat_lock)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(Notification.BigTextStyle().bigText(body))
            .setAutoCancel(true)
            .build()
        runCatching { nm.notify(UPDATE_ID, n) }
    }

    /** "알 수 없는 앱 설치" 허용이 없을 때 설정 화면으로 보내는 알림. 첫 자체 업데이트 때 한 번 필요하다. */
    fun onUpdateNeedsPermission(context: Context, name: String) {
        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        nm.createNotificationChannel(NotificationChannel(UPDATE_CHANNEL, "업데이트", NotificationManager.IMPORTANCE_DEFAULT))
        val settings = PendingIntent.getActivity(
            context, 1,
            Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${context.packageName}"))
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val n = Notification.Builder(context, UPDATE_CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_lock)
            .setContentTitle("업데이트 설치 허용 필요")
            .setContentText("$name 을 받았지만 설치 권한이 없어요. 눌러서 허용해 주세요")
            .setContentIntent(settings)
            .setAutoCancel(true)
            .build()
        runCatching { nm.notify(UPDATE_ID, n) }
    }

    fun onStateChanged(context: Context, locked: Boolean) {
        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        nm.createNotificationChannel(NotificationChannel(CHANNEL, "잠금 상태", NotificationManager.IMPORTANCE_DEFAULT))
        val note = android.app.Notification.Builder(context, CHANNEL)
            .setSmallIcon(if (locked) R.drawable.ic_stat_lock else R.drawable.ic_stat_unlock)
            .setContentTitle(if (locked) "Outerlock 잠김" else "Outerlock 열림")
            .setContentText(if (locked) "Curbox 포커스를 겁니다" else "Curbox 포커스를 해제합니다")
            .setAutoCancel(true)
            .build()
        runCatching { nm.notify(ID, note) }
    }

    /** Shizuku가 죽어 suspend 해제를 못 한 상태 — 사용자에게 재시작을 요청한다. */
    fun onShizukuStuck(context: Context) {
        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        nm.createNotificationChannel(NotificationChannel(CHANNEL, "잠금 상태", NotificationManager.IMPORTANCE_DEFAULT))
        val n = Notification.Builder(context, CHANNEL)
            .setSmallIcon(android.R.drawable.stat_sys_warning)
            .setContentTitle("Shizuku가 꺼져 있습니다")
            .setContentText("앱 잠금 상태를 적용하려면 Shizuku 앱을 열어 다시 시작하세요")
            .setAutoCancel(true)
            .build()
        nm.notify(41, n)
    }
}
