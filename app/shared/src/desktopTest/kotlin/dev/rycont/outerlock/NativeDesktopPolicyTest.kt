package dev.rycont.outerlock

import java.nio.file.Files
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull

class NativeDesktopPolicyTest {
    @Test fun publishesDirectlyWithoutLegacyFilesAndRetainsRulesOnReadFailure() {
        val root = Files.createTempDirectory("outerlock-native-policy").toFile()
        try {
            val paths = DesktopPaths(root, root.resolve("config"), root.resolve("cache"))
            val rule = "block https://fixture.invalid/path"
            var available = false
            var state: EntityState? = EntityState(listOf(
                LockedEntity(rule, EntityKind.Network, listOf("pluck")),
                LockedEntity("fixture.invalid", EntityKind.DNS, listOf("nextdns")),
            ))
            val writer = EntityDesktopEnforcer(paths, read = { state },
                networkEnforcerAvailable = { available }, maintainGuards = {})
            val url = "https://fixture.invalid/locked"
            assertNull(writer.tick(url, true).locked)
            assertFalse(paths.netRules.exists())
            assertNull(readBackNetworkRules(paths.netRules, emptySet()))
            available = true
            assertEquals(true, writer.tick(url, true).locked)
            assertFalse(paths.policy.exists())
            assertEquals("$rule\n", paths.netRules.readText())
            assertEquals(setOf(rule), readBackNetworkRules(paths.netRules, setOf(rule)))
            assertNull(readBackNetworkRules(paths.netRules, emptySet()))
            state = null
            assertNull(writer.tick(url, true).locked)
            assertEquals("$rule\n", paths.netRules.readText())
            state = EntityState(emptyList())
            assertEquals(false, writer.tick(url, true).locked)
            assertEquals(emptySet(), readBackNetworkRules(paths.netRules, emptySet()))
        } finally {
            root.deleteRecursively()
        }
    }
}
