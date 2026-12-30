package dev.rycont.outerlock

import java.nio.file.Files
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse

class FlatpakLoginAutostartTest {
    @Test fun freshConfigRequestsAndRemembersGrant() {
        val dir = Files.createTempDirectory("outerlock-autostart-test")
        try {
            val config = dir.resolve("config")
            var requests = 0
            FlatpakLoginAutostart(config).ensure { requests++; FlatpakLoginAutostart.Result.ENABLED }
            assertEquals("ENABLED\n", Files.readString(config.resolve("login-autostart-portal-v1")))
            FlatpakLoginAutostart(config).ensure { requests++; FlatpakLoginAutostart.Result.DECLINED }
            assertEquals(1, requests)
        } finally { dir.toFile().deleteRecursively() }
    }

    @Test fun remembersDenialButAllowsAnUnavailableBackendToRecover() {
        val dir = Files.createTempDirectory("outerlock-autostart-test")
        try {
            val config = dir.resolve("config")
            val enrollment = FlatpakLoginAutostart(config)
            var requests = 0
            enrollment.ensure { requests++; FlatpakLoginAutostart.Result.UNAVAILABLE }
            assertFalse(Files.exists(config))
            enrollment.ensure { requests++; FlatpakLoginAutostart.Result.DECLINED }
            assertEquals("DECLINED\n", Files.readString(config.resolve("login-autostart-portal-v1")))
            enrollment.ensure { requests++; FlatpakLoginAutostart.Result.ENABLED }
            assertEquals(2, requests)
        } finally { dir.toFile().deleteRecursively() }
    }
}
