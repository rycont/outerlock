package dev.rycont.outerlock

import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URI

/** The price an unlock has now. The server decides it: 1x in social mode, else 2x. */
data class UnlockTerms(val social: Boolean, val rate: Int)

enum class OwnerResult { OK, SIGN_IN, ALREADY_OPEN, RATE_CHANGED, INSUFFICIENT, REFUSED, UNVERIFIED }

/** The only owner writes are unlock, lock and turning social mode off. Nothing reports device state. */
class OwnerApi(
    private val session: () -> String?,
    private val open: (String) -> HttpURLConnection = { path ->
        URI("https://outerlock.rycont.workers.dev$path").toURL().openConnection() as HttpURLConnection
    },
) {
    private class Reply(val status: Int, val body: JSONObject?, val etag: String?)

    private fun call(method: String, path: String, body: String? = null, ifMatch: String? = null): Reply? {
        val token = session() ?: return Reply(401, null, null)
        return runCatching {
            val c = open(path)
            try {
                c.instanceFollowRedirects = false
                c.useCaches = false
                c.connectTimeout = 5000
                c.readTimeout = 5000
                c.requestMethod = method
                c.setRequestProperty("Authorization", "Bearer $token")
                c.setRequestProperty("Accept", "application/json")
                ifMatch?.let { c.setRequestProperty("If-Match", it) }
                if (body != null) {
                    c.setRequestProperty("Content-Type", "application/json")
                    c.doOutput = true
                    c.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
                }
                val status = c.responseCode
                val stream = if (status in 200..299) c.inputStream else c.errorStream
                val bytes = stream?.use { it.readNBytes(1_048_577) }
                require(bytes == null || bytes.size <= 1_048_576)
                Reply(status, bytes?.let { runCatching { JSONObject(it.toString(Charsets.UTF_8)) }.getOrNull() }, c.getHeaderField("ETag"))
            } finally {
                c.disconnect()
            }
        }.getOrNull()
    }

    private fun failure(reply: Reply?): OwnerResult = when (reply?.status) {
        401, 403 -> OwnerResult.SIGN_IN
        409 -> when (reply.body?.optString("error")) {
            "already_open" -> OwnerResult.ALREADY_OPEN
            "rate_changed" -> OwnerResult.RATE_CHANGED
            "insufficient" -> OwnerResult.INSUFFICIENT
            else -> OwnerResult.REFUSED
        }
        400, 404 -> OwnerResult.REFUSED
        else -> OwnerResult.UNVERIFIED
    }

    fun terms(): UnlockTerms? = call("GET", "/api/unlock")?.takeIf { it.status == 200 }?.body?.let {
        runCatching { UnlockTerms(it.getBoolean("social"), it.getInt("rate")) }.getOrNull()
    }

    /** One tap, one request. An ambiguous result is never replayed. */
    fun unlock(minutes: Int, rate: Int, now: Long = System.currentTimeMillis()): OwnerResult {
        if (minutes !in 1..MAX_MINUTES) return OwnerResult.REFUSED
        val body = JSONObject().put("until", now + minutes * 60_000L).put("rate", rate).toString()
        val reply = call("POST", "/api/unlock", body)
        return if (reply?.status == 200) OwnerResult.OK else failure(reply)
    }

    fun lock(): OwnerResult {
        val seen = call("GET", "/api/lock")
        val tag = seen?.takeIf { it.status == 204 }?.etag ?: return failure(seen)
        val reply = call("POST", "/api/lock", ifMatch = tag)
        return if (reply?.status == 200) OwnerResult.OK else failure(reply)
    }

    fun socialOff(): OwnerResult {
        val reply = call("POST", "/api/social-mode/off", "{}")
        return if (reply?.status == 200) OwnerResult.OK else failure(reply)
    }

    /** Raw ledger summary JSON, or null when it cannot be read. */
    fun bankSummary(): String? = call("GET", "/bank/summary")?.takeIf { it.status == 200 }?.body?.toString()

    companion object {
        const val MAX_MINUTES = 525_600
    }
}
