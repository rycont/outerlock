package dev.rycont.outerlock

import java.nio.file.Files
import java.nio.file.LinkOption.NOFOLLOW_LINKS
import java.nio.file.Path

/** Local self-report only; Outerlock neither reads nor claims to verify Zen's profile. */
internal class ZenInstallAcknowledgment(
    config: Path,
    version: String = ZenExtensionRelease.VERSION,
) {
    init { require(version.matches(Regex("[0-9]+[.][0-9]+[.][0-9]+"))) }
    private val marker = config.resolve("zen-installed-$version")

    fun acknowledged(): Boolean = Files.isRegularFile(marker, NOFOLLOW_LINKS)

    fun set(value: Boolean) {
        if (value) {
            Files.createDirectories(marker.parent)
            if (!acknowledged()) Files.createFile(marker)
        } else {
            Files.deleteIfExists(marker)
        }
    }

    companion object {
        fun local() = ZenInstallAcknowledgment(Path.of(checkNotNull(System.getenv("XDG_CONFIG_HOME"))))
    }
}
