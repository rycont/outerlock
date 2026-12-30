package dev.rycont.outerlock

import dev.rycont.outerlock.OwnerKeyHandoffProtocol as P
import java.security.KeyPairGenerator
import java.security.spec.MGF1ParameterSpec
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.spec.OAEPParameterSpec
import javax.crypto.spec.PSource
import org.junit.Assert.*
import org.junit.Test

/** Fault-injection tests of the handoff state machine with a software RSA key and an in-memory, failure-capable store. */
internal class OwnerKeyHandoffEngineTest {
    private val oaep = OAEPParameterSpec("SHA-256", "MGF1", MGF1ParameterSpec.SHA1, PSource.PSpecified.DEFAULT)
    class Crash : RuntimeException("simulated process death")

    /** Durable "disk" survives across engine instances, which models process death. */
    internal class Disk { var pending: P.Pending? = null; var keypair: java.security.KeyPair? = null; var stored: String? = null; val logs = mutableListOf<String>() }
    private inner class FakePort(val d: Disk, var clock: Long = 1_000L) : HandoffPort {
        var failWritePendingAt = Int.MAX_VALUE; var writes = 0; var failDeleteKeypair = false; var failSave = false
        var crashBeforeClear = false; var crashAfterClear = false; var decrypts = 0; var failCreate = false
        override fun now() = clock
        override fun readPending() = d.pending
        override fun writePending(p: P.Pending?): Boolean {
            writes++
            if (writes >= failWritePendingAt) return false
            if (p == null && crashBeforeClear) throw Crash()
            d.pending = p
            if (p == null && crashAfterClear) throw Crash()
            return true
        }
        override fun hasKeypair() = d.keypair != null
        override fun publicKey() = d.keypair?.public?.encoded
        override fun createKeypair(): ByteArray? { if (failCreate) return null; d.keypair = KeyPairGenerator.getInstance("RSA").apply { initialize(2048) }.generateKeyPair(); return d.keypair!!.public.encoded }
        override fun deleteKeypair(): Boolean { if (failDeleteKeypair) return false; d.keypair = null; return true }
        override fun keyStored() = d.stored != null
        override fun decrypt(ct: ByteArray): ByteArray? { decrypts++; return runCatching {
            Cipher.getInstance("RSA/ECB/OAEPWithSHA-256AndMGF1Padding").apply { init(Cipher.DECRYPT_MODE, d.keypair!!.private, oaep) }.doFinal(ct) }.getOrNull() }
        override fun saveKeyIfAbsent(key: String): Boolean { if (failSave || d.stored != null) return false; d.stored = key; return true }
        override fun log(line: String) { d.logs += line }
    }

    private val goodKey = "dummy-owner-key-for-fault-tests-0123456789"
    private fun cipherFor(d: Disk, nonce: String, key: String = goodKey): String =
        Base64.getEncoder().encodeToString(Cipher.getInstance("RSA/ECB/OAEPWithSHA-256AndMGF1Padding").apply { init(Cipher.ENCRYPT_MODE, d.keypair!!.public, oaep) }.doFinal("$nonce|$key".toByteArray()))
    private fun setup(): Triple<Disk, FakePort, OwnerKeyHandoffEngine> { val d = Disk(); val p = FakePort(d); val e = OwnerKeyHandoffEngine(p); e.ensurePending(); return Triple(d, p, e) }
    private val shell = 2000

    @Test fun happyPathStoresOnceAndConsumesState() {
        val (d, _, e) = setup(); val ct = cipherFor(d, d.pending!!.nonce)
        assertEquals(P.Result.OK, e.receive(ct, shell)); assertEquals(goodKey, d.stored); assertNull(d.pending); assertNull(d.keypair)
        assertEquals(P.Result.ALREADY_STORED, e.receive(ct, shell))           // replay after success
        assertTrue(d.logs.none { it.contains(goodKey) })                       // no key in any log line
    }
    @Test fun publishedLineHasOnlyNonSecretMaterial() {
        val (d, _, _) = setup(); val line = d.logs.single { it.startsWith("pub=") }
        assertTrue(line.contains("nonce=${d.pending!!.nonce}") && line.contains("fp=") && line.contains("expiresAt="))
    }
    @Test fun failedAttemptCounterWriteRefusesWithoutDecrypting() {
        val (d, p, e) = setup(); val ct = cipherFor(d, d.pending!!.nonce)
        p.failWritePendingAt = p.writes + 1                                    // the write-ahead counter write fails
        assertEquals(P.Result.STORAGE_FAILED, e.receive(ct, shell)); assertEquals(0, p.decrypts); assertNull(d.stored)
        assertEquals(0, d.pending!!.attempts)                                  // nothing was counted or consumed
    }
    @Test fun attemptCapHoldsAndIsEnforcedFromPersistedState() {
        val (d, p, e) = setup(); val bad = cipherFor(d, "ffffffffffffffffffffffffffffffff")
        repeat(P.MAX_ATTEMPTS) { assertEquals(P.Result.BAD_NONCE, e.receive(bad, shell)) }
        assertEquals(P.MAX_ATTEMPTS, d.pending!!.attempts)
        val before = p.decrypts
        val good = cipherFor(d, d.pending!!.nonce)
        p.failWritePendingAt = 0; p.failDeleteKeypair = true                  // cleanup cannot be made durable
        assertEquals(P.Result.TOO_MANY_ATTEMPTS, e.receive(good, shell)); assertEquals(before, p.decrypts); assertNull(d.stored)
        assertEquals(P.MAX_ATTEMPTS, d.pending!!.attempts)                     // counter still persisted at the cap
        // a restarted process (fresh engine, same disk) still refuses from the persisted counter
        val e2 = OwnerKeyHandoffEngine(FakePort(d).also { it.failWritePendingAt = 0; it.failDeleteKeypair = true })
        assertEquals(P.Result.TOO_MANY_ATTEMPTS, e2.receive(good, shell)); assertNull(d.stored)
    }
    @Test fun failedClearAfterValidDecryptStoresNothingAndKeyNeverLeaks() {
        val (d, p, e) = setup(); val ct = cipherFor(d, d.pending!!.nonce)
        p.failWritePendingAt = p.writes + 2                                    // counter write ok, clear fails
        assertEquals(P.Result.STORAGE_FAILED, e.receive(ct, shell)); assertNull(d.stored); assertEquals(1, d.pending!!.attempts)
        p.failWritePendingAt = Int.MAX_VALUE
        assertEquals(P.Result.OK, e.receive(ct, shell)); assertEquals(goodKey, d.stored)   // recoverable once storage works; still single use
    }
    @Test fun storeFailureAfterClearIsNotReplayable() {
        val (d, p, e) = setup(); val ct = cipherFor(d, d.pending!!.nonce); p.failSave = true
        assertEquals(P.Result.STORE_FAILED, e.receive(ct, shell)); assertNull(d.stored); assertNull(d.pending)
        p.failSave = false
        assertEquals(P.Result.NO_PENDING, e.receive(ct, shell)); assertNull(d.stored)      // same ciphertext cannot be replayed
        e.ensurePending(); assertNotNull(d.pending)                            // a fresh pairing is published for a redo
    }
    @Test fun processDeathAfterClearBeforeSaveCannotReplay() {
        val (d, p, e) = setup(); val ct = cipherFor(d, d.pending!!.nonce); p.crashAfterClear = true
        try { e.receive(ct, shell); fail() } catch (_: Crash) {}
        val e2 = OwnerKeyHandoffEngine(FakePort(d))                            // restart
        assertEquals(P.Result.NO_PENDING, e2.receive(ct, shell)); assertNull(d.stored)
    }
    @Test fun processDeathBeforeClearKeepsStateAndCountsTheAttempt() {
        val (d, p, e) = setup(); val ct = cipherFor(d, d.pending!!.nonce); p.crashBeforeClear = true
        try { e.receive(ct, shell); fail() } catch (_: Crash) {}
        assertEquals(1, d.pending!!.attempts); assertNull(d.stored)
        assertEquals(P.Result.OK, OwnerKeyHandoffEngine(FakePort(d)).receive(ct, shell))
    }
    @Test fun expiredStateIsRefusedEvenWhenCleanupFails() {
        val (d, p, e) = setup(); val ct = cipherFor(d, d.pending!!.nonce)
        p.clock += P.TTL_MS; p.failWritePendingAt = 0; p.failDeleteKeypair = true
        assertEquals(P.Result.EXPIRED, e.receive(ct, shell)); assertEquals(0, p.decrypts); assertNull(d.stored)
        assertEquals(P.Result.EXPIRED, e.receive(ct, shell))                   // still refused on the next try
    }
    @Test fun storedKeyIsNeverOverwrittenAndNothingIsDecrypted() {
        val (d, p, e) = setup(); val ct = cipherFor(d, d.pending!!.nonce); d.stored = "existing-key-value"
        assertEquals(P.Result.ALREADY_STORED, e.receive(ct, shell)); assertEquals("existing-key-value", d.stored); assertEquals(0, p.decrypts)
        e.ensurePending(); assertNull(d.pending); assertNull(d.keypair)       // pending material is discarded once a key exists
    }
    @Test fun senderUidIsCheckedBeforeAnythingElse() {
        val (d, p, e) = setup(); val ct = cipherFor(d, d.pending!!.nonce)
        for (uid in listOf(-1, 10123, 1000, 2001)) assertEquals(P.Result.SENDER_REFUSED, e.receive(ct, uid))
        assertEquals(0, p.decrypts); assertEquals(0, d.pending!!.attempts); assertNull(d.stored)
    }
    @Test fun concurrentDeliveriesOfTheSameCiphertextYieldExactlyOneOk() {
        val (d, _, e) = setup(); val ct = cipherFor(d, d.pending!!.nonce)
        val results = java.util.Collections.synchronizedList(mutableListOf<P.Result>())
        val ts = (1..8).map { Thread { results += e.receive(ct, shell) } }; ts.forEach { it.start() }; ts.forEach { it.join() }
        assertEquals(1, results.count { it == P.Result.OK }); assertEquals(goodKey, d.stored)
    }
    @Test fun nonDurableNonceIsNeverPublished() {
        val d = Disk(); val p = FakePort(d); p.failWritePendingAt = 1
        OwnerKeyHandoffEngine(p).ensurePending()
        assertTrue(d.logs.none { it.startsWith("pub=") }); assertNull(d.keypair)
    }
    @Test fun badCiphertextShapesAreCountedAndRefused() {
        val (d, p, e) = setup()
        assertEquals(P.Result.DECRYPT_FAILED, e.receive("A".repeat(10), shell))
        assertEquals(P.Result.BAD_INPUT, e.receive("A".repeat(P.MAX_CT_CHARS + 1), shell))
        assertEquals(P.Result.BAD_INPUT, e.receive(null, shell)); assertNull(d.stored)
    }
}
