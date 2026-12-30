package dev.rycont.outerlock

import java.io.InputStream
import java.io.IOException
import java.net.URI
import javax.net.ssl.HttpsURLConnection

/** The stream is a doorbell. Neither event data nor heartbeats can change policy. */
object PublicLockEvents {
    private const val URL = "https://outerlock.rycont.workers.dev/locked/changes"
    fun open(): HttpsURLConnection = (URI(URL).toURL().openConnection() as HttpsURLConnection).apply {
        instanceFollowRedirects = false
        useCaches = false
        connectTimeout = 10_000
        readTimeout = 75_000
        setRequestProperty("Accept", "text/event-stream")
    }

    fun valid(conn: HttpsURLConnection): Boolean = conn.responseCode == 200 &&
        conn.contentType?.substringBefore(';')?.trim()?.equals("text/event-stream", ignoreCase = true) == true

    /** Only 503 admission-limit responses use Retry-After (server contract: seconds). */
    fun retryAfterMs(conn: HttpsURLConnection): Long? = if (conn.responseCode == 503) {
        conn.getHeaderField("Retry-After")?.trim()?.toLongOrNull()?.takeIf { it in 1..300 }?.let { it * 1000L }
    } else null

    /** Read bounded frames and ignore all data, IDs, and unrecognized event names. */
    fun consume(input: InputStream, onHeartbeat: () -> Unit = {}, onChanged: () -> Unit) {
        var event: String? = null
        var line = StringBuilder()
        var afterCr = false
        while (!Thread.currentThread().isInterrupted) {
            val c = input.read()
            if (c == -1) return
            if (c == 10 && afterCr) { afterCr = false; continue }
            afterCr = c == 13
            if (c != 10 && c != 13) {
                if (line.length >= 1024) throw IOException("SSE line too large")
                line.append(c.toChar())
                continue
            }
            val value = line.toString()
            line = StringBuilder()
            when {
                value.isEmpty() -> {
                    when (event) {
                        "changed" -> { onHeartbeat(); onChanged() }
                        "heartbeat" -> onHeartbeat()
                    }
                    event = null
                }
                value.startsWith(":") -> onHeartbeat()
                value.startsWith("event:") -> event = value.substringAfter(':').removePrefix(" ")
            }
        }
    }
}
