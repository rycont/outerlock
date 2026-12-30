package dev.rycont.outerlock

internal interface Aead { fun encrypt(plain: ByteArray): ByteArray; fun decrypt(blob: ByteArray): ByteArray? }

/** Where an older install kept the key (encrypted with the same Keystore key). */
internal sealed class LegacyRead { object Absent : LegacyRead(); class Present(val blob: ByteArray) : LegacyRead(); object Error : LegacyRead() }
internal interface LegacyKeySource { fun read(): LegacyRead; fun remove(): Boolean }

/** The stored owner key. All access shares [lock] with the handoff engine, so check-then-store sequences are atomic against
 * manual save/clear. State is whatever the disk confirms; there is no cached copy. */
internal class OwnerKeyVault(private val store: DurableBlobStore, private val aead: Aead, val lock: Any, private val legacy: LegacyKeySource? = null) {
    /** Move an old encrypted entry into the durable file without re-encrypting. Verified before the old entry is removed;
     * never overwrites an existing key. Returns true when the old entry is in an unresolved state (unreadable, malformed,
     * undecryptable, or present but not safely migrated), which blocks the handoff. Nothing here prints key material. */
    private fun migrate(): Boolean {
        val src = legacy ?: return false
        val blob = when (val r = src.read()) { LegacyRead.Absent -> return false; LegacyRead.Error -> return true; is LegacyRead.Present -> r.blob }
        val plain = runCatching { aead.decrypt(blob) }.getOrNull() ?: return true
        when (store.state()) {
            BlobState.ABSENT -> {
                if (!store.write(blob)) return true
                val back = store.read()?.let { runCatching { aead.decrypt(it) }.getOrNull() } ?: return true
                if (!back.contentEquals(plain)) return true
                return !src.remove() && src.read() != LegacyRead.Absent
            }
            BlobState.PRESENT -> { val cur = store.read()?.let { runCatching { aead.decrypt(it) }.getOrNull() }; if (cur != null && cur.contentEquals(plain)) src.remove(); return false }
            BlobState.UNKNOWN -> return true
        }
    }
    fun has(): Boolean = synchronized(lock) { migrate(); store.exists() }
    /** For the handoff: true unless the key is confirmed absent (unknown counts as possibly stored). */
    fun mayExist(): Boolean = synchronized(lock) { val blocked = migrate(); blocked || store.state() != BlobState.ABSENT }
    fun read(): String? = synchronized(lock) { migrate(); store.read()?.let { runCatching { aead.decrypt(it) }.getOrNull() }?.let { String(it, Charsets.UTF_8) } }
    /** Explicit user replace (HomeSettings). */
    fun save(key: String): Boolean = synchronized(lock) {
        val k = key.trim(); if (k.isEmpty()) return false
        val ok = runCatching { store.write(aead.encrypt(k.toByteArray(Charsets.UTF_8))) }.getOrDefault(false)
        if (ok) legacy?.remove()
        ok
    }
    /** Handoff only: never replaces an existing or possibly existing key. */
    fun saveIfAbsent(key: String): Boolean = synchronized(lock) { if (migrate() || store.state() != BlobState.ABSENT) false else save(key) }
    /** True only if the key is gone everywhere (old entry removed and the file durably absent). */
    fun clear(): Boolean = synchronized(lock) { val l = legacy?.let { s -> when (s.read()) { LegacyRead.Absent -> true; LegacyRead.Error -> false; is LegacyRead.Present -> s.remove() && s.read() == LegacyRead.Absent } } ?: true; l && store.delete() }
}
