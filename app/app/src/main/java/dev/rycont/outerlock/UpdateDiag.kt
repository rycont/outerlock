package dev.rycont.outerlock

import org.json.JSONObject

/**
 * 업데이트 시도 진단(알림에 코드가 없던 문제 보완). 시도(session+generation)에 묶어 저장한다.
 * - begin: 새 시도 시작 시 이전 진단(과 이전 시도 결과 칸)을 지운다.
 * - 현재 시도와 session/generation이 다른 콜백은 현재 칸을 덮지 않고 "이전 세션" 칸에 따로 둔다.
 * - 콜백 수신(인박스 대기)과 적용된 최종 결과를 구분한다. commit 호출 후 예외는 "최종 결과 불명"이다.
 * - 외부 문자열(콜백 메시지)은 URL/쿼리/토큰/긴 토큰형 문자열을 가리고 120자로 제한한다. 예외는 클래스명만 쓴다.
 */
internal object UpdateDiag {
    enum class Outcome { APPLIED, PENDING_INBOX, INBOX_LOST, STALE }
    interface Store { fun cur(): String; fun putCur(v: String); fun stale(): String; fun putStale(v: String) }

    private fun enc(session: Int, gen: Long, state: String, detail: String, ts: String) =
        JSONObject().put("s", session).put("g", gen).put("state", state).put("d", detail).put("t", ts).toString()
    private fun dec(raw: String): JSONObject? = runCatching { JSONObject(raw) }.getOrNull()

    /** 현재 진단의 읽기-비교-쓰기는 모두 이 락 하나로 직렬화한다(A가 읽은 뒤 B가 시작하고 A가 쓰는 경쟁 방지). */
    private val lock = Any()

    fun begin(store: Store, ts: String) = synchronized(lock) { store.putCur(enc(-1, 0, "시작(세션 전)", "", ts)); store.putStale("") }
    fun bind(store: Store, session: Int, gen: Long, ts: String) = synchronized(lock) { store.putCur(enc(session, gen, "세션 생성", "", ts)) }
    fun pre(store: Store, phase: String, detail: String, ts: String) = synchronized(lock) {
        val c = dec(store.cur()) ?: return@synchronized
        store.putCur(enc(c.getInt("s"), c.getLong("g"), "사전 실패($phase)", sanitize(detail), ts))
    }
    /** 세션 구간 예외. commit 호출 후라면 설치가 진행됐을 수 있으므로 실패로 단정하지 않는다. */
    fun sessionException(store: Store, session: Int, gen: Long, commitCalled: Boolean, cls: String, ts: String) = synchronized(lock) {
        val c = dec(store.cur()) ?: return@synchronized
        if (c.getInt("s") != session || c.getLong("g") != gen) return@synchronized
        store.putCur(enc(session, gen, if (commitCalled) "commit 호출 후 예외 · 최종 결과 불명" else "commit 호출 전 예외 · 설치 시작 안 됨", sanitize(cls), ts))
    }
    fun callback(store: Store, session: Int, gen: Long, status: Int, message: String?, other: String?, outcome: Outcome, ts: String) = synchronized(lock) {
        val body = "코드 $status ${installStatusName(status)} · ${sanitize(message)}" + (other?.let { " · 관련 패키지 ${sanitize(it)}" } ?: "")
        val c = dec(store.cur())
        if (c == null || c.getInt("s") != session || c.getLong("g") != gen || outcome == Outcome.STALE) {
            store.putStale(enc(session, gen, "이전 세션 결과(현재 시도와 무관, 무시됨)", body, ts)); return@synchronized
        }
        val state = when (outcome) {
            Outcome.APPLIED -> "최종 결과(적용됨)"
            Outcome.PENDING_INBOX -> "콜백 수신(적용 대기 · 인박스, 적용 여부는 이 화면이 갱신하지 않음)"
            Outcome.INBOX_LOST -> "콜백 수신(기록 실패 · 유실 가능)"
            Outcome.STALE -> error("unreachable")
        }
        store.putCur(enc(session, gen, state, body, ts))
    }
    fun display(store: Store): String {
        fun line(label: String, raw: String): String? = dec(raw)?.let { "$label ${it.getString("t")} 세션 ${it.getInt("s")}/세대 ${it.getLong("g")} · ${it.getString("state")}" + it.getString("d").let { d -> if (d.isBlank()) "" else " · $d" } }
        return listOfNotNull(line("현재 시도", store.cur()), line("참고", store.stale())).joinToString("\n")
    }

    /** 알림 제목/본문 선택(순수). 적용 대기(pending)면 완료/실패를 단정하지 않는다. */
    fun notifyText(name: String, ok: Boolean, pending: Boolean, detail: String?): Pair<String, String> {
        val d = detail?.let { " ($it)" } ?: ""
        return when {
            pending -> "업데이트 결과 수신" to "$name 설치 결과를 받았어요. 적용 확인 대기 중이에요$d"
            ok -> "업데이트 완료" to "$name 으로 갱신됐어요$d"
            else -> "업데이트 실패" to "$name 설치가 안 됐어요$d. 다음 확인 때 다시 시도해요"
        }
    }

    fun sanitize(s: String?): String {
        var t = s.orEmpty().replace(Regex("[\\u0000-\\u001f]"), " ")
        t = t.replace(Regex("(?i)https?://\\S+"), "[url]")
        t = t.replace(Regex("(?i)bearer\\s+\\S+"), "[redacted]")
        t = t.replace(Regex("(?i)(token|secret|key|password|auth\\w*|sig\\w*)\\s*[=:]\\s*\\S+"), "$1=[redacted]")
        t = t.replace(Regex("[?&][A-Za-z0-9_.-]+=\\S+"), "[query]")
        // 긴 토큰형 문자열은 가린다. 알려진 INSTALL_FAILED_* / INSTALL_PARSE_FAILED_* 상수만 남긴다.
        t = t.replace(Regex("[A-Za-z0-9_\\-+/=]{24,}")) { if (Regex("INSTALL_(PARSE_)?FAILED_[A-Z0-9_]+").matches(it.value)) it.value else "[redacted]" }
        return t.trim().take(120)
    }
}
