package dev.rycont.outerlock

import java.io.File
import java.security.KeyPairGenerator
import java.security.spec.MGF1ParameterSpec
import javax.crypto.Cipher
import javax.crypto.IllegalBlockSizeException
import javax.crypto.spec.OAEPParameterSpec
import javax.crypto.spec.PSource
import org.junit.Assert.*
import org.junit.Test

/** JVM tests of the pure handoff rules and the exact RSA-OAEP parameters (software key stands in for the Keystore key). */
class OwnerKeyHandoffProtocolTest {
    private val P = OwnerKeyHandoffProtocol
    private val now = 1_000_000L
    private val pend = OwnerKeyHandoffProtocol.Pending("0123456789abcdef0123456789abcdef", now)
    private val oaep = OAEPParameterSpec("SHA-256", "MGF1", MGF1ParameterSpec.SHA1, PSource.PSpecified.DEFAULT)
    private fun parse(s: String) = P.parse(s.toByteArray(), pend)

    @Test fun precheckOrderAndRefusals() {
        assertEquals(OwnerKeyHandoffProtocol.Result.OK, P.precheck(pend, now + 1, false, 2000, 344))
        assertEquals(OwnerKeyHandoffProtocol.Result.OK, P.precheck(pend, now + 1, false, 0, 344))
        assertEquals(OwnerKeyHandoffProtocol.Result.SENDER_REFUSED, P.precheck(pend, now + 1, false, 10234, 344))
        assertEquals(OwnerKeyHandoffProtocol.Result.SENDER_REFUSED, P.precheck(pend, now + 1, false, -1, 344))      // unknown sender refused
        assertEquals(OwnerKeyHandoffProtocol.Result.BAD_INPUT, P.precheck(pend, now + 1, false, 2000, 0))
        assertEquals(OwnerKeyHandoffProtocol.Result.BAD_INPUT, P.precheck(pend, now + 1, false, 2000, P.MAX_CT_CHARS + 1))
        assertEquals(OwnerKeyHandoffProtocol.Result.ALREADY_STORED, P.precheck(pend, now + 1, true, 2000, 344))      // never overwrite
        assertEquals(OwnerKeyHandoffProtocol.Result.NO_PENDING, P.precheck(null, now, false, 2000, 344))
        assertEquals(OwnerKeyHandoffProtocol.Result.EXPIRED, P.precheck(pend, now + P.TTL_MS, false, 2000, 344))
        assertEquals(OwnerKeyHandoffProtocol.Result.EXPIRED, P.precheck(pend, now - 1, false, 2000, 344))            // clock moved back
        assertEquals(OwnerKeyHandoffProtocol.Result.TOO_MANY_ATTEMPTS, P.precheck(pend.copy(attempts = P.MAX_ATTEMPTS), now + 1, false, 2000, 344))
        assertEquals(OwnerKeyHandoffProtocol.Result.SENDER_REFUSED, P.precheck(null, now, true, 1, 0))               // sender is checked before anything else
    }
    @Test fun parseAcceptsExactFormatOnly() {
        val key = "k".repeat(40)
        assertEquals(OwnerKeyHandoffProtocol.Result.OK to key, parse("${pend.nonce}|$key"))
        assertEquals(OwnerKeyHandoffProtocol.Result.BAD_NONCE, parse("ffffffffffffffffffffffffffffffff|$key").first)
        assertEquals(OwnerKeyHandoffProtocol.Result.MALFORMED, parse("${pend.nonce}:$key").first)
        assertEquals(OwnerKeyHandoffProtocol.Result.MALFORMED, parse("${pend.nonce}|short").first)
        assertEquals(OwnerKeyHandoffProtocol.Result.MALFORMED, parse("${pend.nonce}|has space in it").first)
        assertEquals(OwnerKeyHandoffProtocol.Result.MALFORMED, parse("${pend.nonce}|line\nbreak_key").first)
        assertEquals(OwnerKeyHandoffProtocol.Result.MALFORMED, parse("${pend.nonce}|" + "k".repeat(P.MAX_KEY_BYTES + 1)).first)
        assertEquals(OwnerKeyHandoffProtocol.Result.OK, parse("${pend.nonce}|" + "k".repeat(P.MAX_KEY_BYTES)).first)
        assertNull(parse("ffffffffffffffffffffffffffffffff|$key").second)       // no key returned on failure
        assertEquals(OwnerKeyHandoffProtocol.Result.MALFORMED, P.parse(byteArrayOf(0xC3.toByte()), pend).first)
    }
    @Test fun nonceIsRandomHex() {
        val a = P.newNonce(); val b = P.newNonce()
        assertEquals(32, a.length); assertTrue(a.all { it in "0123456789abcdef" }); assertNotEquals(a, b)
    }
    @Test fun maxPayloadFitsOaepAndOneByteMoreFailsWithoutTruncation() {
        val kp = KeyPairGenerator.getInstance("RSA").apply { initialize(2048) }.generateKeyPair()
        val enc = Cipher.getInstance("RSA/ECB/OAEPWithSHA-256AndMGF1Padding").apply { init(Cipher.ENCRYPT_MODE, kp.public, oaep) }
        val fit = ("${pend.nonce}|" + "k".repeat(P.MAX_KEY_BYTES)).toByteArray()
        assertEquals(P.RSA_OAEP_SHA256_MAX_PLAINTEXT, fit.size)
        val ct = enc.doFinal(fit); assertEquals(256, ct.size)
        val dec = Cipher.getInstance("RSA/ECB/OAEPWithSHA-256AndMGF1Padding").apply { init(Cipher.DECRYPT_MODE, kp.private, oaep) }
        assertArrayEquals(fit, dec.doFinal(ct))
        try { enc.doFinal(fit + 'x'.code.toByte()); fail("must not truncate") } catch (e: IllegalBlockSizeException) { /* fails closed */ }
    }
    /** Host side uses openssl pkeyutl with oaep/sha256/mgf1-sha1; the phone decrypts with these exact JCE parameters. */
    @Test fun opensslHostEncryptionDecryptsWithPhoneParameters() {
        val dir = kotlin.io.path.createTempDirectory().toFile()
        try {
            val pb = ProcessBuilder("sh", "-c", "openssl genrsa -out k.pem 2048 2>/dev/null && openssl pkcs8 -topk8 -nocrypt -in k.pem -outform DER -out k.p8 && openssl rsa -in k.pem -pubout -outform DER -out pub.der 2>/dev/null").directory(dir)
            if (pb.start().waitFor() != 0) { println("SKIP openssl unavailable"); return }
            val plain = "${pend.nonce}|dummy-owner-key-for-test-only-0123456789"
            val enc = ProcessBuilder("sh", "-c", "printf '%s' '$plain' | openssl pkeyutl -encrypt -pubin -keyform DER -inkey pub.der -pkeyopt rsa_padding_mode:oaep -pkeyopt rsa_oaep_md:sha256 -pkeyopt rsa_mgf1_md:sha1 -out ct.bin").directory(dir)
            assertEquals(0, enc.start().waitFor())
            val priv = java.security.KeyFactory.getInstance("RSA").generatePrivate(java.security.spec.PKCS8EncodedKeySpec(File(dir, "k.p8").readBytes()))
            val dec = Cipher.getInstance("RSA/ECB/OAEPWithSHA-256AndMGF1Padding").apply { init(Cipher.DECRYPT_MODE, priv, oaep) }
            val out = dec.doFinal(File(dir, "ct.bin").readBytes())
            assertEquals(OwnerKeyHandoffProtocol.Result.OK to "dummy-owner-key-for-test-only-0123456789", P.parse(out, pend))
            // host-side length guard: an over-long payload makes openssl fail, never truncate
            val over = ProcessBuilder("sh", "-c", "printf '%s' '${"x".repeat(200)}' | openssl pkeyutl -encrypt -pubin -keyform DER -inkey pub.der -pkeyopt rsa_padding_mode:oaep -pkeyopt rsa_oaep_md:sha256 -pkeyopt rsa_mgf1_md:sha1 -out ct2.bin 2>/dev/null").directory(dir)
            assertNotEquals(0, over.start().waitFor())
        } finally { dir.deleteRecursively() }
    }
}
