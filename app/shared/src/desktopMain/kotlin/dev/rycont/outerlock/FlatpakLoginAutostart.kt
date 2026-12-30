package dev.rycont.outerlock

import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.StandardCopyOption.ATOMIC_MOVE
import java.nio.file.StandardCopyOption.REPLACE_EXISTING

/** A portal request has no read-registration method. Remember the result instead
 * of repeatedly prompting or accessing the host's autostart directory. */
internal class FlatpakLoginAutostart(private val config: Path) {
    enum class Result { ENABLED, DECLINED, UNAVAILABLE }

    fun ensure(request: () -> Result) {
        val record = config.resolve("login-autostart-portal-v1")
        val remembered = runCatching { Files.readString(record).trim() }.getOrNull()
        if (remembered == Result.ENABLED.name || remembered == Result.DECLINED.name) return
        val result = request()
        // A missing/backend-error response can recover after a desktop upgrade.
        if (result == Result.UNAVAILABLE) return
        Files.createDirectories(config)
        val pending = Files.createTempFile(config, ".login-autostart-", ".tmp")
        try {
            Files.writeString(pending, "${result.name}\n")
            Files.move(pending, record, ATOMIC_MOVE, REPLACE_EXISTING)
        } finally {
            Files.deleteIfExists(pending)
        }
    }
}
