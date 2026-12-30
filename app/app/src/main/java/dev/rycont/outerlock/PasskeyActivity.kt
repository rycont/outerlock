package dev.rycont.outerlock

import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.credentials.CreatePublicKeyCredentialRequest
import androidx.credentials.CreatePublicKeyCredentialResponse
import androidx.credentials.CredentialManager
import androidx.credentials.GetCredentialRequest
import androidx.credentials.GetPublicKeyCredentialOption
import androidx.credentials.PublicKeyCredential
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.IOException
import java.net.URI
import java.security.SecureRandom
import javax.net.ssl.HttpsURLConnection

/** Device passkey enrolment and sign-in check. Fully on-device: the stored owner key
 * authorizes directly, or an enrolment request is approved from the Instinct conversation. */
class PasskeyActivity : ComponentActivity() {
    private var status by mutableStateOf("이 기기에 패스키를 등록합니다. 기존 잠금과 인출 동작은 바뀌지 않습니다.")
    private var busy by mutableStateOf(false)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        setContent {
            OuterlockTheme {
                Surface(Modifier.fillMaxSize()) {
                    Column(Modifier.fillMaxWidth().padding(24.dp), verticalArrangement = Arrangement.spacedBy(12.dp)) {
                        Text("패스키", style = MaterialTheme.typography.headlineSmall)
                        Button(onClick = { register() }, enabled = !busy, modifier = Modifier.fillMaxWidth().height(56.dp)) { Text("이 기기에 패스키 등록") }
                        OutlinedButton(onClick = { login() }, enabled = !busy, modifier = Modifier.fillMaxWidth().height(56.dp)) { Text("패스키로 로그인") }
                        Text(status, style = MaterialTheme.typography.bodyMedium)
                    }
                }
            }
        }
    }

    private sealed interface Grant {
        data object Key : Grant
        data class Tok(val value: String) : Grant
    }

    private fun register() {
        if (busy) return
        if (Build.VERSION.SDK_INT < 28) { status = "패스키 등록은 Android 9 이상에서만 됩니다."; return }
        busy = true
        lifecycleScope.launch {
            try {
                status = "등록을 준비하고 있습니다…"
                val grant = withContext(Dispatchers.IO) { obtainGrant() }
                val body = when (grant) { is Grant.Key -> "{}"; is Grant.Tok -> "{\"registrationToken\":\"${grant.value}\"}" }
                val opts = withContext(Dispatchers.IO) { post("register/options", body, grant is Grant.Key, null) }
                status = "기기 확인(지문/PIN)을 진행해 주세요."
                val res = CredentialManager.create(this@PasskeyActivity)
                    .createCredential(this@PasskeyActivity, CreatePublicKeyCredentialRequest(opts.body))
                val reg = (res as? CreatePublicKeyCredentialResponse)?.registrationResponseJson
                    ?: throw IOException("패스키 응답 형식 오류")
                val verifyBody = when (grant) { is Grant.Key -> reg; is Grant.Tok -> JSONObject(reg).put("registrationToken", grant.value).toString() }
                withContext(Dispatchers.IO) { post("register/verify", verifyBody, grant is Grant.Key, opts.cookie) }
                status = "패스키가 등록됐습니다. 아래 버튼으로 한 번 확인해 보세요."
            } catch (e: Exception) { status = explain(e) } finally { busy = false }
        }
    }

    private fun login() {
        if (busy) return
        if (Build.VERSION.SDK_INT < 28) { status = "패스키 로그인은 Android 9 이상에서만 됩니다."; return }
        busy = true
        lifecycleScope.launch {
            try {
                val opts = withContext(Dispatchers.IO) { post("login/options", "{}", false, null) }
                val result = CredentialManager.create(this@PasskeyActivity).getCredential(this@PasskeyActivity,
                    GetCredentialRequest.Builder().addCredentialOption(GetPublicKeyCredentialOption(opts.body)).build())
                val credential = result.credential as? PublicKeyCredential ?: throw IOException("패스키 응답 형식 오류")
                withContext(Dispatchers.IO + kotlinx.coroutines.NonCancellable) {
                    val signed = post("login/verify", credential.authenticationResponseJson, false, opts.cookie)
                    val session = signed.cookie?.substringAfter('=') ?: throw IOException("패스키 세션을 확인하지 못했습니다.")
                    OwnerSession.get(this@PasskeyActivity).save(session)
                }
                finish()
            } catch (e: kotlinx.coroutines.CancellationException) { throw e }
            catch (e: Exception) { status = explain(e) } finally { busy = false }
        }
    }

    /** Owner key on device authorizes directly; otherwise open an enrolment request and wait for approval. */
    private fun obtainGrant(): Grant {
        if (OwnerKeyStore.has(this)) return Grant.Key
        val rid = rand43(); val rsec = rand43()
        post("enrollment-requests", "{\"requestId\":\"$rid\",\"requestSecret\":\"$rsec\"}", false, null)
        runOnUiThread { status = "승인 대기 중입니다. Instinct 대화에서 패스키 등록을 승인해 달라고 말해 주세요." }
        val deadline = System.currentTimeMillis() + 9 * 60_000
        while (System.currentTimeMillis() < deadline) {
            val r = post("enrollment-requests/poll", "{\"requestId\":\"$rid\",\"requestSecret\":\"$rsec\"}", false, null)
            val tok = JSONObject(r.body).optString("registrationToken", "")
            if (tok.isNotEmpty()) { runOnUiThread { status = "승인됐습니다. 기기 확인을 진행해 주세요." }; return Grant.Tok(tok) }
            Thread.sleep(2000)
        }
        throw IOException("승인 시간이 지났습니다. 다시 시도해 주세요.")
    }

    private data class Res(val body: String, val cookie: String?)

    private fun post(path: String, json: String, ownerKey: Boolean, cookie: String?): Res {
        val c = URI("https://outerlock.rycont.workers.dev").resolve("/auth/passkeys/$path").toURL().openConnection() as HttpsURLConnection
        c.instanceFollowRedirects = false; c.useCaches = false
        c.connectTimeout = 8000; c.readTimeout = 8000
        c.doOutput = true; c.requestMethod = "POST"
        c.setRequestProperty("Content-Type", "application/json")
        c.setRequestProperty("Accept", "application/json")
        c.setRequestProperty("Origin", "https://outerlock.rycont.workers.dev")
        if (cookie != null) c.setRequestProperty("Cookie", cookie)
        if (ownerKey) c.setRequestProperty("Authorization", "Bearer " + (OwnerKeyStore.read(this) ?: throw IOException("저장된 소유자 키를 읽지 못했습니다.")))
        val bytes = json.toByteArray(Charsets.UTF_8)
        c.setFixedLengthStreamingMode(bytes.size)
        try {
            c.outputStream.use { it.write(bytes) }
            val code = c.responseCode
            val stream = if (code in 200..299) c.inputStream else c.errorStream
            val text = stream?.use { it.readBytes().toString(Charsets.UTF_8) } ?: ""
            if (code !in 200..299) throw IOException(when (code) {
                403 -> "승인이 확인되지 않았습니다."
                404 -> "요청을 찾지 못했습니다."
                409 -> if (path.startsWith("login")) "등록된 패스키가 없습니다. 먼저 등록해 주세요." else "이미 등록됐거나 한도에 도달했습니다."
                410 -> "승인 요청이 만료됐습니다. 다시 시도해 주세요."
                else -> "요청 실패 ($code)"
            })
            val wanted = if (path == "login/verify") "__Host-outerlock-session=" else "__Host-outerlock-passkey-flow="
            val setCookie = c.headerFields.entries.firstOrNull { it.key?.equals("Set-Cookie", ignoreCase = true) == true }
                ?.value?.map { it.substringBefore(';').trim() }?.firstOrNull { it.startsWith(wanted) }
            return Res(text, setCookie)
        } finally { c.disconnect() }
    }

    private fun explain(e: Exception) = when (e.javaClass.simpleName) {
        "CreateCredentialCancellationException", "GetCredentialCancellationException" -> "기기 확인이 취소됐습니다."
        "NoCredentialException" -> "이 기기에서 쓸 수 있는 패스키가 없습니다."
        else -> e.message ?: "오류가 발생했습니다."
    }

    private fun rand43(): String {
        val b = ByteArray(32); SecureRandom().nextBytes(b)
        return android.util.Base64.encodeToString(b, android.util.Base64.URL_SAFE or android.util.Base64.NO_WRAP or android.util.Base64.NO_PADDING)
    }
}
