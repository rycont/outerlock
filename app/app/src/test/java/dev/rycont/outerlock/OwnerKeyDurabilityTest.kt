package dev.rycont.outerlock

import dev.rycont.outerlock.OwnerKeyHandoffProtocol as P
import java.io.File
import java.security.KeyPairGenerator
import java.security.spec.MGF1ParameterSpec
import java.util.Base64
import java.util.concurrent.CountDownLatch
import javax.crypto.Cipher
import javax.crypto.spec.OAEPParameterSpec
import javax.crypto.spec.PSource
import org.junit.Assert.*
import org.junit.Test

/** Durability and race tests: the disk is the only state, writes can fail or lie, manual save/clear races the handoff. */
internal class OwnerKeyDurabilityTest {
    /** Fault-injecting file system over the real one. */
    private class FaultFs : BlobFs {
        var failSync = false; var failRename = false; var failDelete = false
        var renameReportsFalseButDoesIt = false     // "commit returned false but the change happened"
        var crashAfterSync = false; var deleteReportsFalseButDoesIt = false
        override fun writeSync(f: File, bytes: ByteArray): Boolean { if (failSync) return false; val ok = RealBlobFs.writeSync(f, bytes); if (crashAfterSync) throw RuntimeException("crash"); return ok }
        override fun rename(from: File, to: File): Boolean { if (failRename) return false; val ok = RealBlobFs.rename(from, to); return if (renameReportsFalseButDoesIt) false else ok }
        override fun delete(f: File): Boolean { if (deleteReportsFalseButDoesIt) { RealBlobFs.delete(f); return false }; return if (failDelete) false else RealBlobFs.delete(f) }
        override fun read(f: File) = RealBlobFs.read(f)
        override fun exists(f: File) = RealBlobFs.exists(f)
        var failSyncDir = false
        override fun syncDir(dir: File) = if (failSyncDir) false else RealBlobFs.syncDir(dir)
    }
    private val aead = object : Aead {   // reversible stand-in for Keystore AES-GCM
        override fun encrypt(plain: ByteArray) = "enc:".toByteArray() + plain.reversedArray()
        override fun decrypt(blob: ByteArray) = if (String(blob).startsWith("enc:")) blob.copyOfRange(4, blob.size).reversedArray() else null
    }
    private fun dir() = kotlin.io.path.createTempDirectory().toFile()

    @Test fun failedWriteLeavesOldContentAndReadsReflectDisk() {
        val d = dir(); val fs = FaultFs(); val s = DurableBlobStore(d, "b", fs)
        assertTrue(s.write("v1".toByteArray()))
        fs.failSync = true; assertFalse(s.write("v2".toByteArray())); assertEquals("v1", String(s.read()!!))
        fs.failSync = false; fs.failRename = true; assertFalse(s.write("v3".toByteArray())); assertEquals("v1", String(s.read()!!))
        assertFalse(File(d, "b.tmp").exists())
        d.deleteRecursively()
    }
    @Test fun writeThatReportsFailureButChangedDiskIsSeenAsDiskTruthNotCache() {
        val d = dir(); val fs = FaultFs(); val s = DurableBlobStore(d, "b", fs); s.write("old".toByteArray())
        fs.renameReportsFalseButDoesIt = true
        assertFalse(s.write("new".toByteArray()))                      // caller is told "not confirmed"
        assertEquals("new", String(DurableBlobStore(d, "b").read()!!))  // a fresh reader (restart) sees the real disk
        assertEquals("new", String(s.read()!!))                          // and so does the same store: no stale cached copy
        d.deleteRecursively()
    }
    @Test fun crashMidWriteKeepsOldContentAndTempIsNeverRead() {
        val d = dir(); val fs = FaultFs(); val s = DurableBlobStore(d, "b", fs); s.write("old".toByteArray())
        fs.crashAfterSync = true; try { s.write("new".toByteArray()); fail() } catch (_: RuntimeException) {}
        assertTrue(File(d, "b.tmp").exists()); assertEquals("old", String(DurableBlobStore(d, "b").read()!!))
        d.deleteRecursively()
    }
    @Test fun deleteIsConfirmedOnlyWhenAbsent() {
        val d = dir(); val fs = FaultFs(); val s = DurableBlobStore(d, "b", fs); s.write("x".toByteArray())
        fs.failDelete = true; assertFalse(s.delete()); assertTrue(s.exists())
        fs.failDelete = false; fs.deleteReportsFalseButDoesIt = true; assertTrue(s.delete()); assertFalse(s.exists())   // verified by absence, not by the return value
        d.deleteRecursively()
    }
    @Test fun vaultFailedSaveNeverExposesAnUnconfirmedBlob() {
        val d = dir(); val fs = FaultFs(); val v = OwnerKeyVault(DurableBlobStore(d, "k", fs), aead, Any())
        fs.failRename = true; assertFalse(v.save("first-key-value")); assertFalse(v.has()); assertNull(v.read())
        fs.failRename = false; assertTrue(v.save("first-key-value")); assertEquals("first-key-value", v.read())
        fs.failSync = true; assertFalse(v.save("second-key-value")); assertEquals("first-key-value", v.read()); assertTrue(v.has())
        d.deleteRecursively()
    }
    @Test fun saveIfAbsentNeverOverwritesEvenUnderRace() {
        val d = dir(); val v = OwnerKeyVault(DurableBlobStore(d, "k"), aead, Any())
        val start = CountDownLatch(1); val wins = java.util.Collections.synchronizedList(mutableListOf<String>())
        val ts = (1..12).map { i -> Thread { start.await(); if (v.saveIfAbsent("handoff-key-number-$i")) wins += "handoff-key-number-$i" } }
        ts.forEach { it.start() }; start.countDown(); ts.forEach { it.join() }
        assertEquals(1, wins.size); assertEquals(wins[0], v.read())
        d.deleteRecursively()
    }
    // ---- engine over real durable files, sharing one lock with the vault (the Android wiring) ----
    private val oaep = OAEPParameterSpec("SHA-256", "MGF1", MGF1ParameterSpec.SHA1, PSource.PSpecified.DEFAULT)
    private class Rig(val dir: File, val fs: FaultFs, val vault: OwnerKeyVault, val lock: Any) {
        var kp: java.security.KeyPair? = null; var clock = 1_000L; var decrypts = 0; val logs = mutableListOf<String>()
        val pending = DurableBlobStore(dir, "pending", fs)
        fun engine(): OwnerKeyHandoffEngine = OwnerKeyHandoffEngine(object : HandoffPort {
            override fun now() = clock
            override fun readPending() = pending.read()?.toString(Charsets.UTF_8)?.split("|")?.let { P.Pending(it[0], it[1].toLong(), it[2].toInt()) }
            override fun writePending(p: P.Pending?) = if (p == null) pending.delete() else pending.write("${p.nonce}|${p.createdAtMs}|${p.attempts}".toByteArray())
            override fun hasKeypair() = kp != null
            override fun publicKey() = kp?.public?.encoded
            override fun createKeypair(): ByteArray? { kp = KeyPairGenerator.getInstance("RSA").apply { initialize(2048) }.generateKeyPair(); return kp!!.public.encoded }
            override fun deleteKeypair(): Boolean { kp = null; return true }
            override fun keyStored() = vault.mayExist()
            override fun decrypt(ct: ByteArray): ByteArray? { decrypts++; return runCatching { Cipher.getInstance("RSA/ECB/OAEPWithSHA-256AndMGF1Padding").apply { init(Cipher.DECRYPT_MODE, kp!!.private, OAEP) }.doFinal(ct) }.getOrNull() }
            override fun saveKeyIfAbsent(key: String) = vault.saveIfAbsent(key)
            override fun log(line: String) { logs += line }
        }, lock)
        companion object { val OAEP = OAEPParameterSpec("SHA-256", "MGF1", MGF1ParameterSpec.SHA1, PSource.PSpecified.DEFAULT) }
        fun ct(nonce: String, key: String) = Base64.getEncoder().encodeToString(Cipher.getInstance("RSA/ECB/OAEPWithSHA-256AndMGF1Padding").apply { init(Cipher.ENCRYPT_MODE, kp!!.public, OAEP) }.doFinal("$nonce|$key".toByteArray()))
    }
    private fun rig(): Rig { val d = dir(); val fs = FaultFs(); val lock = Any(); return Rig(d, fs, OwnerKeyVault(DurableBlobStore(d, "k", fs), aead, lock), lock) }
    private val key = "dummy-owner-key-for-durability-0123456789"

    @Test fun counterWriteFailureOnRealFilesRefusesWithoutDecrypt() {
        val r = rig(); val e = r.engine(); e.ensurePending(); val n = r.pending.read()!!.toString(Charsets.UTF_8).split("|")[0]
        r.fs.failSync = true
        assertEquals(P.Result.STORAGE_FAILED, e.receive(r.ct(n, key), 2000)); assertEquals(0, r.decrypts); assertFalse(r.vault.has())
        r.dir.deleteRecursively()
    }
    @Test fun clearThatReportsFalseButHappenedStillCannotReplay() {
        val r = rig(); val e = r.engine(); e.ensurePending(); val n = r.pending.read()!!.toString(Charsets.UTF_8).split("|")[0]; val ct = r.ct(n, key)
        // the pending file is deleted for real while the delete reports failure; delete is confirmed by absence, so it counts as cleared
        r.fs.deleteReportsFalseButDoesIt = true
        assertEquals(P.Result.OK, e.receive(ct, 2000)); r.fs.deleteReportsFalseButDoesIt = false
        assertEquals(key, r.vault.read()); assertFalse(r.pending.exists())
        assertEquals(P.Result.ALREADY_STORED, e.receive(ct, 2000))
        r.dir.deleteRecursively()
    }
    @Test fun manualSaveAndClearRaceNeverMakesHandoffOverwriteOrLoseAnOkResult() {
        repeat(40) {
            val r = rig(); val e = r.engine(); e.ensurePending(); val n = r.pending.read()!!.toString(Charsets.UTF_8).split("|")[0]; val ct = r.ct(n, key)
            val start = CountDownLatch(1); var result: P.Result? = null
            val a = Thread { start.await(); result = e.receive(ct, 2000) }
            val b = Thread { start.await(); r.vault.save("manual-user-entered-key-value") }
            a.start(); b.start(); start.countDown(); a.join(); b.join()
            when (result) {
                P.Result.OK -> assertEquals("manual save after a handoff replaces it only by explicit user action", "manual-user-entered-key-value", r.vault.read())
                P.Result.ALREADY_STORED -> assertEquals("manual-user-entered-key-value", r.vault.read())   // manual first: handoff never overwrote it
                else -> fail("unexpected $result")
            }
            r.dir.deleteRecursively()
        }
    }
    @Test fun manualClearBetweenDeliveriesAllowsOnlyAFreshPairing() {
        val r = rig(); val e = r.engine(); e.ensurePending(); val n1 = r.pending.read()!!.toString(Charsets.UTF_8).split("|")[0]; val ct1 = r.ct(n1, key)
        assertEquals(P.Result.OK, e.receive(ct1, 2000)); assertTrue(r.vault.clear())
        assertEquals(P.Result.NO_PENDING, e.receive(ct1, 2000))          // old ciphertext cannot be replayed after a clear
        e.ensurePending(); val n2 = r.pending.read()!!.toString(Charsets.UTF_8).split("|")[0]; assertNotEquals(n1, n2)
        assertEquals(P.Result.OK, e.receive(r.ct(n2, key), 2000))
        r.dir.deleteRecursively()
    }

    /** In-memory fs with a volatile and a durable directory: only syncDir makes rename/delete durable; crash() rolls back. */
    private class SimFs : BlobFs {
        val data = HashMap<Int, ByteArray>(); var nextId = 0
        var vol = HashMap<String, Int>(); var dur = HashMap<String, Int>(); var failSyncDir = false
        override fun writeSync(f: File, bytes: ByteArray): Boolean { val id = nextId++; data[id] = bytes.copyOf(); vol[f.name] = id; return true }
        override fun rename(from: File, to: File): Boolean { val id = vol.remove(from.name) ?: return false; vol[to.name] = id; return true }
        override fun delete(f: File): Boolean { vol.remove(f.name); return true }
        override fun read(f: File) = vol[f.name]?.let { data[it] }
        override fun exists(f: File) = vol.containsKey(f.name)
        override fun syncDir(dir: File): Boolean { if (failSyncDir) return false; dur = HashMap(vol); return true }
        fun crash() { vol = HashMap(dur) }
    }
    @Test fun confirmedWriteAndDeleteSurviveCrashButUnconfirmedOnesAreNeverReportedAsState() {
        val fs = SimFs(); val d = File("/sim"); val s = DurableBlobStore(d, "b", fs)
        assertTrue(s.write("v1".toByteArray())); fs.crash(); assertEquals("v1", String(s.read()!!))
        assertTrue(s.write("v2".toByteArray())); fs.crash(); assertEquals("v2", String(s.read()!!))       // confirmed => durable
        fs.failSyncDir = true
        assertFalse(s.write("v3".toByteArray()))                                                            // not confirmed
        assertEquals(BlobState.UNKNOWN, s.state()); assertNull(s.read())                                    // memory/page cache is not reported
        fs.crash(); fs.failSyncDir = false; assertEquals("v2", String(s.read()!!))                          // restart rolled back to the last confirmed
        assertTrue(s.delete()); fs.crash(); assertEquals(BlobState.ABSENT, s.state())                       // confirmed delete is durable
        assertTrue(s.write("v4".toByteArray())); fs.failSyncDir = true; assertFalse(s.delete())             // delete not confirmed
        assertTrue(s.exists().not()); fs.failSyncDir = false; fs.crash(); assertEquals("v4", String(s.read()!!))   // and it really came back
    }
    @Test fun nonceCannotBeReplayedAfterConfirmedClearEvenAcrossCrash() {
        val fs = SimFs(); val d = File("/sim"); val lock = Any(); val vault = OwnerKeyVault(DurableBlobStore(d, "k", fs), aead, lock)
        val pend = DurableBlobStore(d, "p", fs)
        assertTrue(pend.write("n|1|0".toByteArray())); assertTrue(pend.delete()); fs.crash(); assertNull(pend.read())
        fs.failSyncDir = true; assertFalse(vault.saveIfAbsent("some-owner-key-value-xx")); assertTrue(vault.mayExist()); assertFalse(vault.has())   // unknown: no save, treated as possibly stored
    }
    private class FakeLegacy(var blob: ByteArray?, var removeOk: Boolean = true, var readError: Boolean = false) : LegacyKeySource {
        override fun read(): LegacyRead = if (readError) LegacyRead.Error else blob?.let { LegacyRead.Present(it) } ?: LegacyRead.Absent
        override fun remove(): Boolean { if (!removeOk) return false; blob = null; return true }
    }
    @Test fun legacyEntryIsMigratedVerifiedThenRemovedAndNeverOverwritesNewKey() {
        val d = dir(); val old = FakeLegacy(aead.encrypt("legacy-owner-key-value".toByteArray()))
        val v = OwnerKeyVault(DurableBlobStore(d, "k"), aead, Any(), old)
        assertTrue(v.has()); assertEquals("legacy-owner-key-value", v.read()); assertNull(old.blob)
        val old2 = FakeLegacy(aead.encrypt("different-legacy-key".toByteArray()))
        val v2 = OwnerKeyVault(DurableBlobStore(d, "k"), aead, Any(), old2)
        assertEquals("legacy-owner-key-value", v2.read()); assertNotNull(old2.blob)
        assertFalse(v2.saveIfAbsent("another-handoff-key-value")); assertEquals("legacy-owner-key-value", v2.read())
        d.deleteRecursively()
    }
    @Test fun unresolvedLegacyBlocksHandoffAndSaveIfAbsent() {
        for (mk in listOf({ FakeLegacy("garbage-undecryptable".toByteArray()) }, { FakeLegacy(null, readError = true) })) {   // present-undecryptable, unreadable/malformed
            val d = dir(); val old = mk(); val v = OwnerKeyVault(DurableBlobStore(d, "k"), aead, Any(), old)
            assertFalse(v.has()); assertTrue(v.mayExist()); assertFalse(v.saveIfAbsent("handoff-key-value-xxxxxx")); assertFalse(v.has())
            if (old.readError) assertFalse(v.clear())                // cannot confirm the old entry is gone
            else { assertTrue(v.clear()); assertNull(old.blob); assertFalse(v.mayExist()) }   // an explicit clear removes a confirmed-present entry
            d.deleteRecursively()
        }
    }
    @Test fun legacyWithFailedCopyOrFailedRemoveBlocksAndKeepsEvidence() {
        val d = dir(); val fs = FaultFs()
        val good = FakeLegacy(aead.encrypt("legacy-owner-key-value".toByteArray())); val v = OwnerKeyVault(DurableBlobStore(d, "k", fs), aead, Any(), good)
        fs.failSync = true; assertTrue(v.mayExist()); assertFalse(v.saveIfAbsent("handoff-key-value-xxxxxx")); assertNotNull(good.blob)
        fs.failSync = false; assertTrue(v.has()); assertNull(good.blob)
        val d2 = dir(); val stuck = FakeLegacy(aead.encrypt("legacy-owner-key-value".toByteArray()), removeOk = false)
        val v2 = OwnerKeyVault(DurableBlobStore(d2, "k"), aead, Any(), stuck)
        assertTrue(v2.mayExist()); assertFalse(v2.clear())
        d.deleteRecursively(); d2.deleteRecursively()
    }
    @Test fun clearRemovesLegacyAndFileAndReportsTrueOnlyWhenBothGone() {
        val d = dir(); val old = FakeLegacy(aead.encrypt("legacy-owner-key-value".toByteArray()))
        val v = OwnerKeyVault(DurableBlobStore(d, "k"), aead, Any(), old)
        assertTrue(v.clear()); assertNull(old.blob); assertFalse(v.has()); assertFalse(v.mayExist())
        d.deleteRecursively()
    }
}
