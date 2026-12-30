package dev.rycont.outerlock

import android.content.Context
import android.util.Log
import org.json.JSONObject

/**
 * 한 번의 확인. 신호판을 읽고, 잠겨 있으면 Curbox 포커스를 짧게 걸고 갱신하고,
 * 열려 있으면 STOP_FOCUS로 즉시 해제한다.
 *
 * 이전에는 STOP_FOCUS를 부르지 않아 한 번 건 포커스는 만료될 때까지 안 풀렸고,
 * 해제 지연이 곧 슬라이스 길이(15분)였다. 이제 서버가 풀리면 다음 틱(3분, Doze 시 최대
 * 약 9분) 안에 STOP을 보내 바로 푼다. 신호판을 못 읽으면 잠그지도 풀지도 않는다(fail-open).
 *
 * 대가는 Curbox의 포커스 통계에 갱신마다 한 행씩 쌓이는 것(startFocus가 매번 insert한다).
 * 시간당 6행. 통계가 더 중요해지면 슬라이스를 늘리고 해제 지연을 받아들이면 된다.
 */
object Tick {
    private const val TAG = "OuterlockTick"
    /**
     * 한 번에 거는 포커스 길이. 틱 간격보다 넉넉히 길어야 갱신 사이에 구멍이 안 생긴다.
     * Doze에서 틱이 9분까지 늘어질 수 있으므로 그보다 길게 잡는다.
     */
    private const val SLICE_MINUTES = 15

    // 알람 틱과 실시간 힌트 틱이 겹쳐도 Curbox START/STOP이 인터리브하지 않도록 직렬화한다.
    @Synchronized
    fun run(context: Context): String = runRecheck(context).details

    internal data class Result(val details: String, val message: String, val confirmedPhoneOpen: Boolean = false, val playAbsentFromPolicy: Boolean = false)

    @Synchronized
    internal fun runRecheck(context: Context, verifyPhoneOpen: Boolean = false): Result {
        runCatching { OwnerKeyHandoff.ensurePending(context) }
        runCatching { ShizukuWake.attach(context) }
        val group = Prefs.groupId(context).takeIf { it.isNotBlank() }
            ?: return Result("Curbox 그룹 없음", "잠글 포커스 그룹을 먼저 고르세요.")
        val packages = readPhonePolicy(context)
            ?: return Result("정책 확인 실패 · 기존 집행 유지", RecheckMessage.format(null, "", "", ""))
        val applied = applyPackages(context, group, packages)
        val locked = packages.isNotEmpty()
        val focus = applyCurbox(context, locked, group)
        val dns = if (locked) runCatching { DnsWatchdog.enforce(context) }.getOrElse { "DNS 감시 실패" } else ""
        return Result(listOf(applied, focus, dns).filter(String::isNotBlank).joinToString(" · "),
            RecheckMessage.format(locked, applied, focus, dns),
            confirmedPhoneOpen = verifyPhoneOpen && !locked && applied == "Curbox 목록 확인" && focus == "열림" && verifyCurboxOpen(context),
            playAbsentFromPolicy = PLAY_STORE !in packages)
    }

    private fun applyPackages(context: Context, group: String, packages: Set<String>): String {
        val curbox = if (runCatching { applyCurboxPackages(context, group, packages) }.getOrDefault(false))
            "Curbox 목록 확인" else "Curbox 목록 확인 실패"
        val shizuku = PackageRestrictions(context).apply(packages)
        return listOf(curbox, shizuku).filter(String::isNotBlank).joinToString(" · ")
    }

    // Update may begin only under a fresh server release AND confirmed actual phone state.
    // The serialized boundary covers the check through session submission, never the APK download.
    @Synchronized
    internal fun <T> withPlayStoreOpen(context: Context, action: () -> T): T? {
        val group = Prefs.groupId(context).takeIf { it.isNotBlank() } ?: return null
        return whenPlayStoreOpen(readPhonePolicy(context), { packages ->
            if (!verifyManagedFocusOrIdle(context, group) || !applyCurboxPackages(context, group, packages)) false
            else PackageRestrictions(context).let { phone ->
                phone.apply(packages)
                phone.storeUsable()
            }
        }, action)
    }

    /** Curbox 포커스 집행(기존 동작 그대로). */
    internal fun applyCurbox(context: Context, locked: Boolean, groupId: String = Prefs.groupId(context)): String {
        if (groupId.isBlank()) return "잠글 포커스 그룹을 먼저 고르세요"

        // 서버 상태가 바뀌었을 때만 알린다. 첫 확인 때는 기록만 한다.
        val state = if (locked) "locked" else "unlocked"
        val prev = Prefs.lastNotified(context)
        if (prev != state) {
            Prefs.setNotified(context, state)
            if (prev.isNotEmpty()) Notify.onStateChanged(context, locked)
        }

        if (!locked) {
            // 서버 해제면 즉시 STOP. 우리 그룹이 걸려 있을 때만 보낸다.
            // STOP_FOCUS는 전부 종료라서 가드를 둔다.
            val curbox = Curbox.connect(context) ?: return "Curbox 연결 실패"
            curbox.use {
                if (!it.isGranted) return "Curbox 권한 없음"
                val remaining = remainingForGroup(it, groupId, Prefs.groupName(context)) ?: return "Curbox 상태 확인 실패"
                if (remaining <= 0) {
                    Log.d(TAG, "unlock: no our-group session, skip STOP")
                    return "열림"
                }
                val status = it.stopFocus()
                Log.d(TAG, "unlock: STOP_FOCUS -> $status")
                return if (status == "OK") "열림" else "열림 · 해제 실패: $status"
            }
            return "열림"
        }

        val curbox = Curbox.connect(context) ?: return "잠김이지만 Curbox 연결 실패"
        curbox.use {
            if (!it.isGranted) return "잠김이지만 Curbox 권한 없음"

            // 이미 우리 그룹으로 충분히 걸려 있으면 갱신을 건너뛴다. 통계 행을 아끼는 용도.
            if ((remainingForGroup(it, groupId, Prefs.groupName(context)) ?: 0) > TickReceiver.INTERVAL_MS / 60_000 + 2) {
                Log.d(TAG, "lock: session already running, skip START")
                return "잠김"
            }
            val status = it.startFocus(groupId, SLICE_MINUTES)
            Log.d(TAG, "lock: START_FOCUS -> $status")
            return if (status == "OK") "잠김" else "잠김이지만 실패: $status"
        }
    }

    private fun verifyCurboxOpen(context: Context): Boolean = runCatching {
        val c = Curbox.connect(context) ?: return false
        c.use {
            if (!it.isGranted) return false
            val raw = it.query("FOCUS_ACTIVE") ?: return false
            JSONObject(raw).optString("active") == "false"
        }
    }.getOrDefault(false)

    /**
     * 우리 그룹으로 걸린 포커스의 남은 분. 다른 그룹이거나 비활성이면 0.
     *
     * 주의: Curbox가 FOCUS_ACTIVE로 돌려주는 focus_group은 id가 아니라 그룹 이름이다
     * (curbox-android CurboxApiCommands.queryState). 그래서 이름으로 먼저 맞추고,
     * id도 같이 받아준다. 이름으로 안 맞추면 해제 때 STOP을 영원히 안 보내게 된다.
     */
    private fun remainingForGroup(curbox: Curbox, groupId: String, groupName: String): Int? = runCatching {
        val json = JSONObject(curbox.query("FOCUS_ACTIVE") ?: return null)
        when (json.optString("active")) { "false" -> return 0; "true" -> Unit; else -> return null }
        val activeGroup = json.optString("focus_group")
        if (activeGroup != groupName && activeGroup != groupId) return 0
        json.optString("focus_remaining").toIntOrNull()
    }.getOrNull()
}
