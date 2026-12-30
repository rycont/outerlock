package dev.rycont.outerlock

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.net.Uri
import android.util.Log
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.UUID

/** Re-check the release on launch and scheduled checks; Android owns installation. */
object Update {
    private const val TAG = "OuterlockUpdate"
    const val ACTION_INSTALL = "dev.rycont.outerlock.INSTALL_UPDATE"

    private const val CHECK_INTERVAL_MS = 30 * 60_000L
    private val checkRunning = java.util.concurrent.atomic.AtomicBoolean(false)

    @Volatile private var waitingForStore = false
    private val openChecks = java.util.concurrent.Executors.newSingleThreadExecutor()

    fun onPlayReleaseHint(context: Context) {
        if (!waitingForStore || checkRunning.get()) return
        openChecks.execute { if (waitingForStore) checkNow(context.applicationContext) }
    }

    fun checkThrottled(context: Context, storeMayBeOpen: Boolean = false) {
        if (waitingForStore) {
            if (storeMayBeOpen) checkNow(context)
            return
        }
        val age = System.currentTimeMillis() - Prefs.lastUpdateCheck(context)
        if (age !in 0 until CHECK_INTERVAL_MS) checkNow(context)
    }

    fun checkNow(context: Context) {
        if (!checkRunning.compareAndSet(false, true)) return
        try { checkNowOnce(context.applicationContext) }
        catch (e: Exception) { diag(context, "확인 실패", e.javaClass.simpleName) }
        finally { checkRunning.set(false) }
    }

    private fun installedCode(context: Context): Long {
        @Suppress("DEPRECATION")
        val info = context.packageManager.getPackageInfo(context.packageName, 0)
        @Suppress("DEPRECATION")
        return if (android.os.Build.VERSION.SDK_INT >= 28) info.longVersionCode else info.versionCode.toLong()
    }

    private fun ownUpdateSessions(c: Context): List<PackageInstaller.SessionInfo> =
        c.packageManager.packageInstaller.mySessions.filter { it.appPackageName == c.packageName && it.installerPackageName == c.packageName }

    internal fun pendingConfirmation(c: Context, id: Int): Boolean = runCatching {
        ownUpdateSessions(c).any { it.sessionId == id && (android.os.Build.VERSION.SDK_INT < 31 || it.isCommitted) }
    }.getOrDefault(false)

    private fun diag(c: Context, stage: String, detail: String) {
        val safe = UpdateDiag.sanitize(detail)
        Log.i(TAG, "$stage: $safe")
        UpdateDiag.pre(updateDiagStore(c), stage, safe, diagStamp())
    }

    private fun checkNowOnce(c: Context) {
        val manifest = fetchManifest() ?: return diag(c, "건너뜀", "manifest unavailable")
        val latest = manifest.optJSONObject("android") ?: return diag(c, "건너뜀", "android manifest missing")
        val code = latest.optInt("versionCode", 0)
        val name = UpdateDiag.sanitize(latest.optString("versionName", "v$code")).ifBlank { "v$code" }
        if (code <= installedCode(c)) {
            waitingForStore = false
            Prefs.setLastUpdateCheck(c, System.currentTimeMillis())
            return diag(c, "건너뜀", "already current (manifest $code)")
        }
        val installer = c.packageManager.packageInstaller
        val sessions = ownUpdateSessions(c)
        if (android.os.Build.VERSION.SDK_INT >= 31) sessions.filterNot { it.isCommitted }.forEach { installer.abandonSession(it.sessionId) }
        if (ownUpdateSessions(c).isNotEmpty()) {
            waitingForStore = false
            Prefs.setLastUpdateCheck(c, System.currentTimeMillis())
            return diag(c, "건너뜀", "waiting for Android installer")
        }
        if (!c.packageManager.canRequestPackageInstalls()) {
            waitingForStore = false
            Prefs.setLastUpdateCheck(c, System.currentTimeMillis())
            diag(c, "건너뜀", "install permission missing")
            Notify.onUpdateNeedsPermission(c, name)
            return
        }
        val sha = latest.optString("sha256")
        val downloadUrl = PublicRelease.androidArtifact(latest.optString("url"), sha)
            ?: return diag(c, "건너뜀", "invalid signed-channel artifact metadata")
        val apk = download(c, downloadUrl, sha, code) ?: return
        val staged = Tick.withPlayStoreOpen(c) {
            if (code <= installedCode(c) || ownUpdateSessions(c).isNotEmpty()) return@withPlayStoreOpen null
            val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL)
            params.setAppPackageName(c.packageName)
            params.setSize(apk.length())
            installer.createSession(params)
        }
        if (staged == null) {
            waitingForStore = true
            return diag(c, "Play 스토어 열림 대기", "서버 목록과 기기에서 Play 스토어가 열린 뒤 설치해요")
        }
        install(c, installer, staged, apk, sha, name, code)
    }

    private fun fetchManifest(): JSONObject? = runCatching {
        val c = URL(PublicRelease.MANIFEST).openConnection() as HttpURLConnection
        c.instanceFollowRedirects = false
        c.connectTimeout = 5_000
        c.readTimeout = 5_000
        try {
            if (c.responseCode != 200) return null
            JSONObject(c.inputStream.bufferedReader().use { it.readText() })
        } finally {
            c.disconnect()
        }
    }.getOrNull()

    /**
     * 거래별 고정 최종 파일(update-<code>-<sha접두>.apk)에 받는다.
     * 임시 파일은 호출마다 고유해서 동시 다운로드가 같은 inode를 쓰는 일이 없고,
     * 같은 디렉터리 rename이라 최종 파일 교체는 원자적이다.
     * 세션에 실제로 복사되는 바이트는 install에서 한 번 더 해시한다.
     */
    private fun download(context: Context, url: String, sha256: String, code: Int): File? = runCatching {
        val final = File(context.cacheDir, "update-$code-${sha256.take(8)}.apk")
        if (final.isFile && sha256(final).equals(sha256, ignoreCase = true)) return final
        val tmp = File(context.cacheDir, "update-${UUID.randomUUID()}.tmp")
        try {
            val c = URL(url).openConnection() as HttpURLConnection
            c.instanceFollowRedirects = false
            c.connectTimeout = 10_000
            c.readTimeout = 60_000
            try {
                if (c.responseCode != 200) { UpdateDiag.pre(updateDiagStore(context), "다운로드", "HTTP ${c.responseCode}", diagStamp()); return null }
                c.inputStream.use { input -> tmp.outputStream().use { input.copyTo(it) } }
            } finally {
                c.disconnect()
            }
            if (!sha256(tmp).equals(sha256, ignoreCase = true)) {
                Log.w(TAG, "sha256 mismatch")
                UpdateDiag.pre(updateDiagStore(context), "다운로드", "sha256 불일치", diagStamp())
                return null
            }
            if (!tmp.renameTo(final)) { UpdateDiag.pre(updateDiagStore(context), "다운로드", "파일 교체 실패", diagStamp()); return null }
            final
        } finally {
            tmp.delete()
        }
    }.getOrElse { UpdateDiag.pre(updateDiagStore(context), "다운로드", "예외 ${it.javaClass.simpleName}", diagStamp()); null }

    private fun sha256(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        file.inputStream().use { input ->
            val buf = ByteArray(64 * 1024)
            while (true) {
                val n = input.read(buf)
                if (n < 0) break
                digest.update(buf, 0, n)
            }
        }
        return digest.digest().joinToString("") { "%02x".format(it) }
    }

    private fun install(c: Context, installer: PackageInstaller, id: Int, apk: File, sha: String, name: String, code: Int) {
        var attemptedCommit = false
        val started = System.currentTimeMillis()
        try {
            installer.openSession(id).use { session ->
                session.openWrite("base.apk", 0, apk.length()).use { out ->
                    val digest = MessageDigest.getInstance("SHA-256")
                    apk.inputStream().use { input ->
                        val buffer = ByteArray(64 * 1024)
                        while (true) {
                            val n = input.read(buffer)
                            if (n < 0) break
                            out.write(buffer, 0, n)
                            digest.update(buffer, 0, n)
                        }
                    }
                    check(digest.digest().joinToString("") { "%02x".format(it) }.equals(sha, true)) { "APK hash changed" }
                    session.fsync(out)
                }
                val submitted = Tick.withPlayStoreOpen(c) {
                    check(code > installedCode(c) && ownUpdateSessions(c).any { it.sessionId == id })
                    val target = Intent(c, InstallResultReceiver::class.java).setAction(ACTION_INSTALL)
                        .setData(Uri.parse("outerlock://install/$id/$started"))
                        .putExtra(Intent.EXTRA_TITLE, name).putExtra(EXTRA_SESSION, id).putExtra(EXTRA_GENERATION, started)
                    val pending = PendingIntent.getBroadcast(c, id, target, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE)
                    UpdateDiag.begin(updateDiagStore(c), diagStamp())
                    UpdateDiag.bind(updateDiagStore(c), id, started, diagStamp())
                    attemptedCommit = true
                    Notify.onUpdateInstalling(c, name, id, started)
                    session.commit(pending.intentSender)
                    true
                } == true
                waitingForStore = !submitted
                if (submitted) {
                    Prefs.setLastUpdateCheck(c, System.currentTimeMillis())
                    diag(c, "Android에 제출", "target $code session $id; waiting for result")
                } else diag(c, "Play 스토어 열림 대기", "확인 전에 스토어가 다시 잠겼어요")
            }
        } catch (e: Exception) {
            diag(c, if (attemptedCommit) "제출 결과 미확인" else "설치 시작 안 됨", e.javaClass.simpleName)
        } finally {
            if (!attemptedCommit) runCatching { installer.abandonSession(id) }
        }
    }

    const val EXTRA_GENERATION = "dev.rycont.outerlock.EXTRA_GENERATION"
    const val EXTRA_SESSION = "dev.rycont.outerlock.EXTRA_SESSION"
    const val ACTION_CONFIRM_UPDATE = "dev.rycont.outerlock.CONFIRM_UPDATE"
}

internal fun diagStamp(): String = java.text.SimpleDateFormat("MM-dd HH:mm:ss", java.util.Locale.US).format(java.util.Date())
internal fun updateDiagStore(c: android.content.Context): UpdateDiag.Store = object : UpdateDiag.Store {
    override fun cur() = Prefs.diag(c, "cur"); override fun putCur(v: String) = Prefs.setDiag(c, "cur", v)
    override fun stale() = Prefs.diag(c, "stale"); override fun putStale(v: String) = Prefs.setDiag(c, "stale", v)
}

internal fun installStatusName(status: Int): String = when (status) {
    0 -> "SUCCESS"; -1 -> "PENDING_USER_ACTION"; 1 -> "FAILURE"; 2 -> "FAILURE_BLOCKED"; 3 -> "FAILURE_ABORTED"
    4 -> "FAILURE_INVALID"; 5 -> "FAILURE_CONFLICT"; 6 -> "FAILURE_STORAGE"; 7 -> "FAILURE_INCOMPATIBLE"; 8 -> "FAILURE_TIMEOUT"
    else -> "UNKNOWN($status)"
}

class InstallResultReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != Update.ACTION_INSTALL) return
        val id = intent.getIntExtra(Update.EXTRA_SESSION, -1)
        val stamp = intent.getLongExtra(Update.EXTRA_GENERATION, 0L)
        val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, Int.MIN_VALUE)
        if (id < 0 || stamp <= 0 || status == Int.MIN_VALUE || intent.dataString != "outerlock://install/$id/$stamp") return
        val osId = intent.getIntExtra(PackageInstaller.EXTRA_SESSION_ID, -1)
        if (osId != id) return
        val app = context.applicationContext
        val name = UpdateDiag.sanitize(intent.getStringExtra(Intent.EXTRA_TITLE)).ifBlank { "새 버전" }
        if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
            @Suppress("DEPRECATION")
            val confirm = intent.getParcelableExtra<Intent>(Intent.EXTRA_INTENT)
            if (confirm != null && Update.pendingConfirmation(app, id)) Notify.onUpdateConfirm(app, name, confirm, id, stamp)
            return
        }
        // The non-exported receiver is called through the explicit per-session PendingIntent.
        // Android can remove a finished session before delivering its terminal result.
        Notify.cancelUpdateNotifications(app, id, stamp)
        val label = "코드 $status ${installStatusName(status)}"
        val message = UpdateDiag.sanitize(intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE))
        UpdateDiag.callback(updateDiagStore(app), id, stamp, status, message, null, UpdateDiag.Outcome.APPLIED, diagStamp())
        Notify.onUpdateDone(app, name, status == PackageInstaller.STATUS_SUCCESS, label + if (message.isBlank()) "" else ": $message")
    }
}
