package dev.rycont.outerlock

import java.nio.file.Files
import kotlin.test.Test
import kotlin.test.assertFalse
import kotlin.test.assertTrue

class ZenInstallAcknowledgmentTest {
    @Test fun persistsAcrossLaunchesAndCanBeRestoredOnlyForThisVersion() {
        val root = Files.createTempDirectory("zen-ack")
        try {
            val old = ZenInstallAcknowledgment(root, "1.1.0")
            val current = ZenInstallAcknowledgment(root, "1.2.0")
            assertFalse(current.acknowledged())
            current.set(true)
            assertTrue(ZenInstallAcknowledgment(root, "1.2.0").acknowledged())
            assertFalse(old.acknowledged())
            assertFalse(ZenInstallAcknowledgment(root, "1.3.0").acknowledged())
            current.set(false)
            assertFalse(ZenInstallAcknowledgment(root, "1.2.0").acknowledged())
        } finally {
            root.toFile().deleteRecursively()
        }
    }
}
