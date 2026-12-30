package dev.rycont.outerlock

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.io.File
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** Per-install owner key, encrypted with a non-exportable Android Keystore AES-GCM key and kept in a no-backup file.
 * Never part of the APK, BuildConfig or logs. Stored state is exactly what the disk confirms (see [DurableBlobStore]).
 * Every operation, including the handoff engine's, uses [LOCK]. */
internal object OwnerKeyStore {
    val LOCK = Any()
    private const val ALIAS = "outerlock-owner-key-v1"
    private const val FILE = "owner-key.bin"

    private val aead = object : Aead {
        private fun key(): SecretKey {
            val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
            (ks.getKey(ALIAS, null) as? SecretKey)?.let { return it }
            val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
            gen.init(KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).setKeySize(256).build())
            return gen.generateKey()
        }
        override fun encrypt(plain: ByteArray): ByteArray { val c = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, key()) }; return c.iv + c.doFinal(plain) }
        override fun decrypt(blob: ByteArray): ByteArray? = runCatching {
            Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, blob.copyOfRange(0, 12))) }.doFinal(blob.copyOfRange(12, blob.size))
        }.getOrNull()
    }
    private fun legacy(c: Context) = object : LegacyKeySource {
        private val p get() = c.getSharedPreferences("outerlock-owner-key", Context.MODE_PRIVATE)
        override fun read(): LegacyRead = runCatching {
            if (!p.contains("blob")) LegacyRead.Absent else LegacyRead.Present(Base64.decode(p.getString("blob", null)!!, Base64.NO_WRAP))
        }.getOrDefault(LegacyRead.Error)
        override fun remove(): Boolean = p.edit().remove("blob").commit()
    }
    private fun vault(c: Context) = OwnerKeyVault(DurableBlobStore(File(c.noBackupFilesDir, "outerlock"), FILE).also { File(c.noBackupFilesDir, "outerlock").mkdirs() }, aead, LOCK, legacy(c))

    fun mayExist(c: Context) = vault(c).mayExist()
    fun has(c: Context) = vault(c).has()
    fun read(c: Context): String? = vault(c).read()
    fun save(c: Context, key: String) = vault(c).save(key)
    fun saveIfAbsent(c: Context, key: String) = vault(c).saveIfAbsent(key)
    fun clear(c: Context) = vault(c).clear()
}
