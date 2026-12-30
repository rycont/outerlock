package dev.rycont.outerlock

import dev.rycont.outerlock.OwnerKeyHandoffProtocol as P

/** Everything the engine needs from the platform. Every write reports whether it is durable; the engine fails closed on false. */
internal interface HandoffPort {
    fun now(): Long
    fun readPending(): P.Pending?
    /** Durable write; null clears. Returns false when it could not be made durable. */
    fun writePending(p: P.Pending?): Boolean
    fun hasKeypair(): Boolean
    fun publicKey(): ByteArray?
    /** Creates a fresh non-exportable keypair, returns its public key (X.509 DER) or null. */
    fun createKeypair(): ByteArray?
    fun deleteKeypair(): Boolean
    fun keyStored(): Boolean
    fun decrypt(ct: ByteArray): ByteArray?
    /** Stores the key only if none exists (atomic with [keyStored] under the shared lock). */
    fun saveKeyIfAbsent(key: String): Boolean
    fun log(line: String)
}

/** The whole handoff state machine, serialized by one lock. Persistence rules:
 *  - The attempt counter is written durably BEFORE any decryption. If that write fails, nothing is decrypted.
 *  - The pending state is cleared durably BEFORE the key is stored. If the clear fails, nothing is stored.
 *  - Expiry and the attempt cap are re-derived from persisted state, so a failed cleanup can never reopen a closed window. */
internal class OwnerKeyHandoffEngine(private val port: HandoffPort, private val lock: Any = Any()) {

    fun ensurePending(): Unit = synchronized(lock) {
        if (port.keyStored()) { cleanup(); return }
        var p = port.readPending()
        if (p != null && (P.isExpired(p, port.now()) || p.attempts >= P.MAX_ATTEMPTS || !port.hasKeypair())) { cleanup(); p = port.readPending() }
        if (p != null && !port.hasKeypair()) return          // cleanup could not complete: publish nothing
        if (p == null) {
            if (port.hasKeypair()) port.deleteKeypair()      // orphan keypair without a nonce
            val pub = port.createKeypair() ?: return
            val fresh = P.Pending(P.newNonce(), port.now())
            if (!port.writePending(fresh)) { port.deleteKeypair(); return }   // never publish a nonce that is not durable
            p = fresh
            publish(pub, p); return
        }
        // pending and keypair both present and valid: re-publish the same non-secret line
        port.publicKey()?.let { publish(it, p) }
    }

    private fun publish(pub: ByteArray, p: P.Pending) {
        val fp = java.security.MessageDigest.getInstance("SHA-256").digest(pub).joinToString("") { "%02x".format(it) }
        port.log("pub=${java.util.Base64.getEncoder().encodeToString(pub)} fp=$fp nonce=${p.nonce} expiresAt=${p.createdAtMs + P.TTL_MS}")
    }

    private fun cleanup() { port.writePending(null); port.deleteKeypair() }

    fun receive(ctB64: String?, senderUid: Int): P.Result = synchronized(lock) {
        val p = port.readPending()
        val pre = P.precheck(p, port.now(), port.keyStored(), senderUid, ctB64?.length ?: 0)
        if (pre != P.Result.OK) {
            if (pre == P.Result.EXPIRED || pre == P.Result.TOO_MANY_ATTEMPTS) cleanup()   // best effort; precheck re-derives the same refusal anyway
            return done(pre)
        }
        p!!
        // write-ahead attempt count: if it cannot be made durable, refuse without decrypting
        val counted = p.copy(attempts = p.attempts + 1)
        if (!port.writePending(counted)) return done(P.Result.STORAGE_FAILED)
        val ct = runCatching { java.util.Base64.getMimeDecoder().decode(ctB64) }.getOrNull()
        if (ct == null || ct.size != 256) return done(P.Result.DECRYPT_FAILED)
        val plain = port.decrypt(ct) ?: return done(P.Result.DECRYPT_FAILED)
        val (r, key) = P.parse(plain, counted)
        plain.fill(0)
        if (r != P.Result.OK || key == null) return done(r)
        // single use: durable clear first. If it fails, store nothing and leave the (already counted) pending state.
        if (!port.writePending(null)) return done(P.Result.STORAGE_FAILED)
        port.deleteKeypair()
        return done(if (port.saveKeyIfAbsent(key)) P.Result.OK else P.Result.STORE_FAILED)
    }

    private fun done(r: P.Result): P.Result { port.log("result=$r"); return r }
}
