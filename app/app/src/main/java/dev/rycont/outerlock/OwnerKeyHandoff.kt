package dev.rycont.outerlock

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Log
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.spec.MGF1ParameterSpec
import javax.crypto.Cipher
import javax.crypto.spec.OAEPParameterSpec
import javax.crypto.spec.PSource

/** Android binding for [OwnerKeyHandoffEngine]. Only non-secret material is logged (public key, fingerprint, nonce, expiry, result codes). */
internal object OwnerKeyHandoff {
    private const val TAG = "OuterlockHandoff"
    private const val ALIAS = "outerlock-handoff-rsa-v1"
    private const val PENDING_FILE = "handoff-pending.txt"
    private val OAEP = OAEPParameterSpec("SHA-256", "MGF1", MGF1ParameterSpec.SHA1, PSource.PSpecified.DEFAULT)
    @Volatile private var engine: OwnerKeyHandoffEngine? = null

    private fun engine(c: Context): OwnerKeyHandoffEngine = engine ?: synchronized(this) {
        engine ?: OwnerKeyHandoffEngine(port(c.applicationContext), OwnerKeyStore.LOCK).also { engine = it }
    }

    private fun port(c: Context) = object : HandoffPort {
        private fun ks() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        private val dir = java.io.File(c.noBackupFilesDir, "outerlock").also { it.mkdirs() }
        private val file = DurableBlobStore(dir, PENDING_FILE)
        override fun now() = System.currentTimeMillis()
        /** Disk is the only copy; an unreadable or odd file reads as null and is replaced by ensurePending. */
        override fun readPending(): OwnerKeyHandoffProtocol.Pending? {
            val s = file.read()?.toString(Charsets.UTF_8)?.split("|") ?: return null
            return runCatching { OwnerKeyHandoffProtocol.Pending(s[0], s[1].toLong(), s[2].toInt()) }.getOrNull()
        }
        override fun writePending(p: OwnerKeyHandoffProtocol.Pending?): Boolean =
            if (p == null) file.delete() else file.write("${p.nonce}|${p.createdAtMs}|${p.attempts}".toByteArray())
        override fun hasKeypair() = runCatching { ks().containsAlias(ALIAS) }.getOrDefault(false)
        override fun publicKey(): ByteArray? = runCatching { ks().getCertificate(ALIAS).publicKey.encoded }.getOrNull()
        override fun createKeypair(): ByteArray? = runCatching {
            val gen = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_RSA, "AndroidKeyStore")
            gen.initialize(
                KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_DECRYPT).setKeySize(2048)
                    .setDigests(KeyProperties.DIGEST_SHA256, KeyProperties.DIGEST_SHA1)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_RSA_OAEP).build()
            )
            gen.generateKeyPair().public.encoded
        }.getOrNull()
        override fun deleteKeypair() = runCatching { ks().deleteEntry(ALIAS); true }.getOrDefault(false)
        override fun keyStored() = OwnerKeyStore.mayExist(c)
        override fun decrypt(ct: ByteArray): ByteArray? = runCatching {
            val cipher = Cipher.getInstance("RSA/ECB/OAEPWithSHA-256AndMGF1Padding")
            cipher.init(Cipher.DECRYPT_MODE, ks().getKey(ALIAS, null) as PrivateKey, OAEP)
            cipher.doFinal(ct)
        }.getOrNull()
        override fun saveKeyIfAbsent(key: String) = OwnerKeyStore.saveIfAbsent(c, key)
        override fun log(line: String) { Log.i(TAG, line) }
    }

    fun ensurePending(c: Context) = engine(c).ensurePending()
    fun receive(c: Context, ctB64: String?, senderUid: Int) = engine(c).receive(ctB64, senderUid)
}

/** Exported only so `adb shell am broadcast` can reach it. See the manifest snippet; the sender-uid check here is the real gate. */
class OwnerKeyHandoffReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val uid = if (Build.VERSION.SDK_INT >= 34) sentFromUid else -1   // unknown sender (-1) is refused
        OwnerKeyHandoff.receive(context, intent.getStringExtra("ct"), uid)
    }
}
