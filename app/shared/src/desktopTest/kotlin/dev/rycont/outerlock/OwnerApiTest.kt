package dev.rycont.outerlock

import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.net.HttpURLConnection
import java.net.URI
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class OwnerApiTest {
    private class Fake(val path: String, val status: Int, val reply: String = "{}", val tag: String? = null) :
        HttpURLConnection(URI("https://example.invalid$path").toURL()) {
        val sent = ByteArrayOutputStream()
        val headers = mutableMapOf<String, String>()
        override fun setRequestProperty(key: String, value: String) { headers[key] = value }
        override fun getOutputStream() = sent
        override fun getResponseCode() = status
        override fun getInputStream() = ByteArrayInputStream(reply.toByteArray())
        override fun getErrorStream() = ByteArrayInputStream(reply.toByteArray())
        override fun getHeaderField(name: String) = if (name == "ETag") tag else null
        override fun connect() {}
        override fun disconnect() {}
        override fun usingProxy() = false
    }

    private fun api(calls: MutableList<Fake>, token: String? = "session", answer: (String, Int) -> Fake) =
        OwnerApi({ token }) { path -> answer(path, calls.size).also(calls::add) }

    @Test fun `unlock sends only the deadline and the shown price`() {
        val calls = mutableListOf<Fake>()
        val result = api(calls) { path, _ -> Fake(path, 200) }.unlock(5, 2, now = 1000)
        assertEquals(OwnerResult.OK, result)
        assertEquals("/api/unlock", calls.single().path)
        assertEquals("Bearer session", calls.single().headers["Authorization"])
        val body = JSONObject(calls.single().sent.toString())
        assertEquals(setOf("until", "rate"), body.keySet())
        assertEquals(301_000L, body.getLong("until"))
        assertEquals(2, body.getInt("rate"))
    }

    @Test fun `a changed price is reported and not retried`() {
        val calls = mutableListOf<Fake>()
        val result = api(calls) { path, _ -> Fake(path, 409, """{"error":"rate_changed","rate":2}""") }.unlock(5, 1)
        assertEquals(OwnerResult.RATE_CHANGED, result)
        assertEquals(1, calls.size)
    }

    @Test fun `lock binds to the state it just read`() {
        val calls = mutableListOf<Fake>()
        val result = api(calls) { path, n -> if (n == 0) Fake(path, 204, tag = "\"t1\"") else Fake(path, 200) }.lock()
        assertEquals(OwnerResult.OK, result)
        assertEquals("\"t1\"", calls[1].headers["If-Match"])
    }

    @Test fun `no session means nothing is sent`() {
        val calls = mutableListOf<Fake>()
        val api = api(calls, token = null) { path, _ -> Fake(path, 200) }
        assertEquals(OwnerResult.SIGN_IN, api.unlock(5, 1))
        assertNull(api.terms())
        assertEquals(0, calls.size)
    }
}
