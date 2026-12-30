package dev.rycont.outerlock

import java.security.MessageDigest
import java.security.SecureRandom

/** Pure rules of the one-shot owner-key handoff. No Android types, so they run on the JVM.
 * Wire format of the RSA-OAEP plaintext: 32 lowercase hex chars (nonce) + '|' + owner key (UTF-8). */
internal object OwnerKeyHandoffProtocol {
    const val TTL_MS = 30 * 60 * 1000L
    const val MAX_ATTEMPTS = 5
    const val MAX_CT_CHARS = 1024               // base64 of a 256-byte RSA-2048 block is 344 chars
    const val RSA_OAEP_SHA256_MAX_PLAINTEXT = 190   // 256 - 2*32 - 2
    const val NONCE_HEX_CHARS = 32
    const val MAX_KEY_BYTES = RSA_OAEP_SHA256_MAX_PLAINTEXT - NONCE_HEX_CHARS - 1   // 157
    const val MIN_KEY_BYTES = 8
    /** Only the adb shell (2000) or root (0) may deliver. -1 (unknown sender) is refused. */
    val ALLOWED_SENDER_UIDS = setOf(2000, 0)

    enum class Result { OK, NO_PENDING, EXPIRED, ALREADY_STORED, TOO_MANY_ATTEMPTS, SENDER_REFUSED, BAD_INPUT, DECRYPT_FAILED, BAD_NONCE, MALFORMED, STORE_FAILED, STORAGE_FAILED }

    data class Pending(val nonce: String, val createdAtMs: Long, val attempts: Int = 0)

    fun newNonce(random: SecureRandom = SecureRandom()): String =
        ByteArray(16).also { random.nextBytes(it) }.joinToString("") { "%02x".format(it) }

    fun isExpired(p: Pending, nowMs: Long) = nowMs - p.createdAtMs >= TTL_MS || nowMs < p.createdAtMs

    /** Checks that run before any decryption. Order matters: never decrypt for a refused sender or stored key. */
    fun precheck(p: Pending?, nowMs: Long, alreadyStored: Boolean, senderUid: Int, ctLen: Int): Result = when {
        senderUid !in ALLOWED_SENDER_UIDS -> Result.SENDER_REFUSED
        ctLen <= 0 || ctLen > MAX_CT_CHARS -> Result.BAD_INPUT
        alreadyStored -> Result.ALREADY_STORED          // never overwrite a stored key
        p == null -> Result.NO_PENDING
        isExpired(p, nowMs) -> Result.EXPIRED
        p.attempts >= MAX_ATTEMPTS -> Result.TOO_MANY_ATTEMPTS
        else -> Result.OK
    }

    /** Splits the decrypted plaintext. Returns the owner key, or a failure result; never logs or returns it on failure. */
    fun parse(plain: ByteArray, p: Pending): Pair<Result, String?> {
        val s = runCatching { String(plain, Charsets.UTF_8) }.getOrNull() ?: return Result.MALFORMED to null
        if (s.length < NONCE_HEX_CHARS + 1 + MIN_KEY_BYTES || s[NONCE_HEX_CHARS] != '|') return Result.MALFORMED to null
        val nonce = s.substring(0, NONCE_HEX_CHARS)
        // constant time, equal-length compare
        if (!MessageDigest.isEqual(nonce.toByteArray(Charsets.US_ASCII), p.nonce.toByteArray(Charsets.US_ASCII))) return Result.BAD_NONCE to null
        val key = s.substring(NONCE_HEX_CHARS + 1)
        if (key.toByteArray(Charsets.UTF_8).size !in MIN_KEY_BYTES..MAX_KEY_BYTES || key.any { it.isISOControl() || it.isWhitespace() }) return Result.MALFORMED to null
        return Result.OK to key
    }
}
