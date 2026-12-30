package dev.rycont.outerlock

import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

/** 시간 은행 한 줄. delta가 +면 적립, -면 사용. */
data class BankEntry(val delta: Long, val reason: String, val balanceAfter: Long, val at: Instant)

data class BankSummary(val balance: Long, val entries: List<BankEntry>)

/**
 * 시간 은행 읽기 전용 보기. 신호판 주소 옆의 /bank/summary를 읽는다(인증 없음, 읽기만).
 * 적립/사용 기록은 서버에서만 쓴다. 앱은 비밀키를 갖지 않는다.
 */
object Bank {
    /** 읽기 전용 토큰. 잔고 조회만 되고 잠금/기록은 못 바꾼다. 쓰기 키는 앱에 없다. */
    private val READ_TOKEN get() = Secrets.readToken
    private val kst = ZoneId.of("Asia/Seoul")
    private val timeFmt = DateTimeFormatter.ofPattern("HH:mm").withZone(kst)
    private val dayFmt = DateTimeFormatter.ofPattern("M월 d일 (E)", java.util.Locale.KOREAN).withZone(kst)
    fun time(i: Instant): String = timeFmt.format(i)
    fun day(i: Instant): String = dayFmt.format(i)
    fun korean(sec: Long): String { val a = kotlin.math.abs(sec); return "%d시간 %d분 %d초".format(a / 3600, a % 3600 / 60, a % 60) }

    fun fetch(statusUrl: String): BankSummary? = runCatching {
        val url = statusUrl.trimEnd('/').removeSuffix("/status").removeSuffix("/lock") + "/bank/summary"
        val c = URL(url).openConnection() as HttpURLConnection
        c.connectTimeout = 5_000
        c.readTimeout = 5_000
        c.setRequestProperty("Authorization", "Bearer " + READ_TOKEN)
        try {
            if (c.responseCode != 200) return null
            decodeSummary(c.inputStream.bufferedReader().use { it.readText() })
        } finally {
            c.disconnect()
        }
    }.getOrNull()

    /** Same wire decoder for the existing reader and the owner's one-shot private read. */
    fun decodeSummary(body: String): BankSummary? {
        val json = JSONObject(body)
            if (json.isNull("balance_seconds")) return null
            val arr = json.getJSONArray("entries")
            return BankSummary(
                json.getLong("balance_seconds"),
                (0 until arr.length()).map {
                    val e = arr.getJSONObject(it)
                    BankEntry(
                        e.getLong("delta_seconds"),
                        e.getString("reason"),
                        e.getLong("balance_after_seconds"),
                        Instant.parse(e.getString("recorded_at")),
                    )
                },
            )
    }

    fun hms(sec: Long): String {
        val a = kotlin.math.abs(sec)
        return "%d:%02d:%02d".format(a / 3600, a % 3600 / 60, a % 60)
    }
}
