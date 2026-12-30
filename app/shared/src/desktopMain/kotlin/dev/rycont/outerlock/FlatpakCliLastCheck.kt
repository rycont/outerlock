package dev.rycont.outerlock

import java.nio.file.Files
import java.nio.file.LinkOption.NOFOLLOW_LINKS
import java.nio.file.Path
import java.nio.file.StandardCopyOption.ATOMIC_MOVE
import java.nio.file.StandardCopyOption.REPLACE_EXISTING
import java.nio.file.attribute.PosixFilePermissions

/** A record of an earlier read, not a stored portal grant or evidence of enforcement. */
internal class FlatpakCliLastCheck(private val file: Path) {
    fun read(): String? = runCatching {
        if (!Files.isRegularFile(file, NOFOLLOW_LINKS)) return null
        Files.newInputStream(file, NOFOLLOW_LINKS).use { input ->
            input.readNBytes(65).toString(Charsets.UTF_8).takeIf(PreloadDocument::validId)
        }
    }.getOrNull()

    fun record(id: String) {
        require(PreloadDocument.validId(id))
        val folder = Files.createDirectories(file.parent)
        val temp = Files.createTempFile(folder, ".cli-check-", ".tmp",
            PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rw-------")))
        try {
            Files.writeString(temp, id)
            Files.move(temp, file, ATOMIC_MOVE, REPLACE_EXISTING)
        } finally {
            Files.deleteIfExists(temp)
        }
    }

    fun forget() { Files.deleteIfExists(file) }

    companion object {
        fun current(): FlatpakCliLastCheck? = System.getenv("XDG_CONFIG_HOME")?.let {
            FlatpakCliLastCheck(Path.of(it, "outerlock", "last-cli-check"))
        }
    }
}
