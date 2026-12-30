package dev.rycont.outerlock

import org.junit.Assert.*
import org.junit.Test

class PhonePolicyTest {
    private val play = """{"id":"com.android.vending","kind":"Android","groups":[]}"""
    private val other = """{"id":"com.example.app","kind":"Android","groups":["android-phone"]}"""
    private val nonPhone = """{"id":"vp","kind":"CLI","groups":[]}"""

    @Test fun onlyServerAndroidEntriesReachPhoneAndPartialReleaseKeepsOtherBlocks() {
        assertEquals(setOf(PLAY_STORE, "com.example.app"), androidBlockList("[$play,$other,$nonPhone]"))
        assertEquals(setOf("com.example.app"), androidBlockList("[$other,$nonPhone]"))
        assertEquals(emptySet<String>(), androidBlockList("[$nonPhone]"))
        assertEquals(emptySet<String>(), androidBlockList("[]"))
    }

    @Test fun failedOrMalformedPolicyIsNotAnEmptyPolicy() {
        assertNull(androidBlockList("{}")); assertNull(androidBlockList("[$play,$play]"))
        assertNull(androidBlockList(play.replace(PLAY_STORE, "invalid/path").let { "[$it]" }))
    }

    @Test fun updateWaitsForBothServerReleaseAndVerifiedPhoneAndDoesNotUnlockOtherPackages() {
        val actions = mutableListOf<String>()
        fun attempt(raw: String, actual: Boolean) = whenPlayStoreOpen(androidBlockList(raw), { packages ->
            actions += packages.sorted().joinToString(",")
            actual
        }) { actions += "install"; true }
        assertNull(attempt("{}", true))
        assertNull(attempt("[$play,$other]", true))
        assertTrue(actions.isEmpty())
        assertNull(attempt("[$other]", false))
        assertTrue(attempt("[$other]", true) == true)
        assertEquals(listOf("com.example.app", "com.example.app", "install"), actions)
    }
}
