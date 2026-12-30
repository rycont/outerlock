package dev.rycont.outerlock

import java.nio.file.Files
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFails
import kotlin.test.assertFalse

class ZenExtensionReleaseTest {
    private val hash = "8b8dd67a08127ed4737f4ab4ce535ef3305a32073d6886918d249f684009ca35"
    private fun catalog(path: String = "/releases/zen/outerlock-1.2.0.xpi", sha: String = hash, size: Int = 10_313) =
        """{"zen":{"versionCode":1,"versionName":"1.2.0","url":"$path","sha256":"$sha","size":$size}}""".toByteArray()

    @Test fun acceptsOnlyPinnedArtifactOnTheOfficialOrigin() {
        assertEquals("https://outerlock.rycont.workers.dev/releases/zen/outerlock-1.2.0.xpi",
            ZenExtensionRelease.artifactUrl(catalog()).toASCIIString())
        assertEquals("https://outerlock.rycont.workers.dev/releases/zen/outerlock-1.2.0.xpi?sha256=$hash",
            ZenExtensionRelease.browserUrl(ZenExtensionRelease.artifactUrl(catalog())).toASCIIString())
        for (path in listOf("https://outsider.example/test.xpi", "//outsider.example/test.xpi", "/releases/zen/../test.xpi",
            "/releases/zen/test.xpi?redirect=1", "/releases/desktop/test.xpi", "/releases/zen/test.zip", "/releases/zen/outerlock-1.1.0.xpi")) {
            assertFails { ZenExtensionRelease.artifactUrl(catalog(path)) }
        }
        assertFails { ZenExtensionRelease.artifactUrl(catalog(sha = "a".repeat(64))) }
        assertFails { ZenExtensionRelease.artifactUrl(catalog(size = 10_312)) }
    }

    @Test fun rejectsFailedVerificationBeforeCreatingAnyFile() {
        val root = Files.createTempDirectory("outerlock-zen-test")
        try {
            for (blob in listOf(byteArrayOf(), ByteArray(10_313), ByteArray(10_314))) {
                assertFails {
                    ZenExtensionRelease.prepare(root) { url, _ ->
                        if (url.path == "/releases/manifest") {
                            assertEquals("zen=1.2.0", url.rawQuery)
                            catalog()
                        } else blob
                    }
                }
                assertFalse(Files.exists(root.resolve("outerlock-zen")))
            }
        } finally {
            Files.deleteIfExists(root)
        }
    }
}
