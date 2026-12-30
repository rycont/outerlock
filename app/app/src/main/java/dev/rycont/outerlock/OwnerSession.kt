package dev.rycont.outerlock

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.io.File
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * The passkey session of the signed-in owner, encrypted with its own Keystore key in no-backup storage.
 * The app holds no device identity: without a session it can only read the lock state.
 */
internal class OwnerSession private constructor(context: Context) {
    private val dir = File(context.noBackupFilesDir, "outerlock-owner-session").apply { mkdirs() }
    private val disk = DurableBlobStore(dir, "session.bin")
    val api = OwnerApi(::read)

    fun save(session: String) {
        require(session.matches(SESSION))
        val cipher = Cipher.getInstance(TRANSFORM).apply { init(Cipher.ENCRYPT_MODE, key()) }
        check(disk.write(cipher.iv + cipher.doFinal(session.toByteArray()))) { "session not saved" }
    }

    private fun read(): String? = runCatching {
        val blob = disk.read() ?: return null
        val cipher = Cipher.getInstance(TRANSFORM).apply { init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, blob, 0, 12)) }
        String(cipher.doFinal(blob, 12, blob.size - 12)).takeIf { it.matches(SESSION) }
    }.getOrNull()

    fun bank(): BankSummary? = api.bankSummary()?.let { runCatching { OwnerLedger.parse(it) }.getOrNull() }

    private fun key(): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (store.getKey(ALIAS, null) as? SecretKey)?.let { return it }
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
        generator.init(
            KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256).build(),
        )
        return generator.generateKey()
    }

    companion object {
        private const val ALIAS = "outerlock.owner.session.v1"
        private const val TRANSFORM = "AES/GCM/NoPadding"
        private val SESSION = Regex("[A-Za-z0-9_-]{43}")

        @Volatile private var singleton: OwnerSession? = null
        fun get(context: Context): OwnerSession = singleton ?: synchronized(this) {
            singleton ?: OwnerSession(context.applicationContext).also { singleton = it }
        }
    }
}
