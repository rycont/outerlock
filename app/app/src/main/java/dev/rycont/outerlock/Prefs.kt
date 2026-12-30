package dev.rycont.outerlock

import android.content.Context

/** 설정은 세 개가 전부다: 신호판 URL, 잠글 포커스 그룹, 마지막 결과. */
object Prefs {
    /** 이 앱은 신호판 하나만 본다. 설정으로 뺄 이유가 없어서 기본값으로 박는다. 바꿀 수는 있다. */
    const val DEFAULT_URL = "https://outerlock.rycont.workers.dev/status"

    private fun of(c: Context) =
        c.applicationContext.getSharedPreferences("outerlock", Context.MODE_PRIVATE)

    fun url(c: Context): String = of(c).getString("url", DEFAULT_URL).orEmpty().ifBlank { DEFAULT_URL }
    fun groupId(c: Context): String = of(c).getString("group_id", "").orEmpty()
    fun groupName(c: Context): String = of(c).getString("group_name", "").orEmpty()
    fun lastResult(c: Context): String = of(c).getString("last", "아직 확인 안 함").orEmpty()
    /** 마지막으로 알린 서버 상태. "locked"/"unlocked", 모르면 "". 첫 기록 때는 알리지 않는다. */
    fun lastNotified(c: Context): String = of(c).getString("notified", "").orEmpty()
    /** manifest를 마지막으로 성공적으로 읽은 시각(epoch ms). 0이면 한 번도 안 읽음. */
    fun lastUpdateCheck(c: Context): Long = of(c).getLong("update_check", 0L)
    /** 설치 진행 중인 버전 이름. 진행 중이 아니면 "". */
    fun pendingUpdate(c: Context): String = of(c).getString("update_pending", "").orEmpty()
    /** 설치 진행이 시작된 시각(epoch ms). update_pending과 짝으로 쓰고, 유예 판정에 쓴다. */
    fun pendingUpdateSince(c: Context): Long = of(c).getLong("update_pending_since", 0L)

    fun setNotified(c: Context, state: String) {
        of(c).edit().putString("notified", state).apply()
    }

    fun setLastUpdateCheck(c: Context, ts: Long) {
        of(c).edit().putLong("update_check", ts).apply()
    }

    fun setPendingUpdate(c: Context, name: String) {
        of(c).edit()
            .putString("update_pending", name)
            .putLong("update_pending_since", if (name.isEmpty()) 0L else System.currentTimeMillis())
            .apply()
    }

    fun setConfig(c: Context, url: String, groupId: String, groupName: String) {
        of(c).edit()
            .putString("url", url)
            .putString("group_id", groupId)
            .putString("group_name", groupName)
            .apply()
    }

    /** 업데이트 진단 칸(현재 시도/이전 세션) 원문. UpdateDiag가 해석한다. */
    fun diag(c: Context, key: String): String = of(c).getString("diag_$key", "").orEmpty()
    fun setDiag(c: Context, key: String, v: String) { of(c).edit().putString("diag_$key", v).apply() }

    fun setLastResult(c: Context, text: String) {
        of(c).edit().putString("last", text).apply()
    }

    /** 신호판 상태를 실제로 적용한 최신 잠금 세대(revision). 0이면 아직 적용 없음. */
    fun appliedLockRev(c: Context): Long = of(c).getLong("lock_rev_applied", 0L)
    /** 링크 힌트가 알린 최신 세대. 이 세대가 읽힐 때까지 그보다 낮은 응답은 적용하지 않는다. */
    fun expectedLockRev(c: Context): Long = of(c).getLong("lock_rev_expected", 0L)

    fun setAppliedLockRev(c: Context, rev: Long) {
        if (rev > appliedLockRev(c)) of(c).edit().putLong("lock_rev_applied", rev).apply()
    }

    fun noteExpectedLockRev(c: Context, rev: Long) {
        if (rev > expectedLockRev(c)) of(c).edit().putLong("lock_rev_expected", rev).apply()
    }

    /** Shizuku로 마지막으로 suspend한 패키지들. 해제는 정확히 이 목록으로 한다. */
    fun shizukuSuspended(c: Context): List<String> =
        of(c).getString("shizuku_suspended", "").orEmpty().split(',').filter { it.isNotBlank() }

    /** 소유권 저널은 crash-safe 경계다 — apply()(비동기)가 아니라 commit()(동기)만 쓰고 결과를 돌려준다. */
    fun setShizukuSuspended(c: Context, pkgs: List<String>): Boolean =
        of(c).edit().putString("shizuku_suspended", pkgs.joinToString(",")).commit()

    /** 마지막 잠금 적용에서 PM이 거부한 suspend 대상(실제 적용 집합과 구분해 남긴다). */
    fun shizukuRefused(c: Context): List<String> =
        of(c).getString("shizuku_refused", "").orEmpty().split(",").filter { it.isNotBlank() }

    fun setShizukuRefused(c: Context, pkgs: List<String>): Boolean =
        of(c).edit().putString("shizuku_refused", pkgs.joinToString(",")).commit()

}
