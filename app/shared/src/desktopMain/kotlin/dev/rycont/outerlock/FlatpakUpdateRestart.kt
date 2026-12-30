package dev.rycont.outerlock

import java.nio.file.Files
import java.nio.file.LinkOption.NOFOLLOW_LINKS
import java.nio.file.Path
import java.nio.file.attribute.PosixFilePermissions
import java.util.UUID
import kotlinx.coroutines.delay
import org.freedesktop.dbus.FileDescriptor
import org.freedesktop.dbus.annotations.DBusInterfaceName
import org.freedesktop.dbus.connections.impl.DBusConnectionBuilder
import org.freedesktop.dbus.interfaces.DBusInterface
import org.freedesktop.dbus.types.UInt32
import org.freedesktop.dbus.types.Variant

/** Restart the same app ref through Flatpak's sand-boxed Spawn portal, not a host command. */
internal object FlatpakUpdateRestart {
    private const val portal = "org.freedesktop.portal.Flatpak"
    private const val restartArg = "--outerlock-update-restart="
    private val commitFormat = Regex("[0-9a-f]{64}")
    private val nonceFormat = Regex("[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
    private val marker = Path.of("/app/.updated")

    @DBusInterfaceName(portal)
    interface SpawnPortal : DBusInterface {
        fun Spawn(
            cwd: ByteArray,
            args: List<ByteArray>,
            fds: Map<UInt32, FileDescriptor>,
            environment: Map<String, String>,
            flags: UInt32,
            options: Map<String, @JvmSuppressWildcards Variant<*>>,
        ): UInt32
    }

    // Distinguish an actual new deployment from briefly respawning the old one.
    internal fun readCommit(info: String): String? {
        var instance = false
        for (line in info.lineSequence()) {
            if (line.startsWith('[')) instance = line == "[Instance]"
            if (instance && line.startsWith("app-commit=")) {
                return line.removePrefix("app-commit=").takeIf(commitFormat::matches)
            }
        }
        return null
    }

    private fun runningCommit() = runCatching { readCommit(Files.readString(Path.of("/.flatpak-info"))) }.getOrNull()
    private fun attemptDirectory(nonce: String) = Path.of(checkNotNull(System.getenv("XDG_CACHE_HOME")), "outerlock-restart-$nonce")
    private fun cstr(value: String) = "$value\u0000".toByteArray(Charsets.UTF_8)

    private fun spawn(nonce: String, background: Boolean) {
        DBusConnectionBuilder.forSessionBus().withShared(false).transportConfig().withTimeout(5000).back().build().use { bus ->
            val service = bus.getRemoteObject(portal, "/org/freedesktop/portal/Flatpak", SpawnPortal::class.java)
            val argv = listOf("/app/bin/outerlock", "$restartArg$nonce") + if (background) listOf("--background") else emptyList()
            // LATEST_VERSION: same app, arch and branch. No host access and no WATCH_BUS flag.
            check(service.Spawn(cstr("/"), argv.map(::cstr), emptyMap(), emptyMap(), UInt32(2), emptyMap()).toLong() > 0)
        }
    }

    /** The child gets here only after the launcher/JVM start and a genuine deployment change. */
    fun prepareReplacement(args: Array<String>): Boolean? {
        val arg = args.firstOrNull { it.startsWith(restartArg) } ?: return null
        val nonce = arg.removePrefix(restartArg)
        if (!nonceFormat.matches(nonce)) return false
        return runCatching {
            val current = checkNotNull(runningCommit())
            val dir = attemptDirectory(nonce)
            val previous = Files.readString(dir.resolve("previous"))
            check(commitFormat.matches(previous) && current != previous)
            Files.createFile(dir.resolve("ready"))
            true
        }.getOrDefault(false)
    }

    suspend fun watch(background: () -> Boolean, restart: () -> Unit) {
        val commit = runningCommit() ?: return
        while (true) {
            if (Files.isRegularFile(marker, NOFOLLOW_LINKS)) {
                val nonce = UUID.randomUUID().toString()
                val dir = attemptDirectory(nonce)
                var ready = false
                try {
                    Files.createDirectory(dir, PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rwx------")))
                    Files.writeString(dir.resolve("previous"), commit)
                    spawn(nonce, background())
                    for (attempt in 0..79) {
                        if (Files.isRegularFile(dir.resolve("ready"), NOFOLLOW_LINKS)) {
                            ready = true
                            break
                        }
                        delay(250)
                    }
                } catch (e: kotlinx.coroutines.CancellationException) {
                    throw e
                } catch (e: Exception) {
                    System.err.println("[Outerlock] Flatpak update restart was not ready: ${e.javaClass.simpleName}")
                } finally {
                    dir.toFile().deleteRecursively()
                }
                if (ready) {
                    restart()
                    return
                }
                // Keep the old process and its policy intact if the new app did not start.
                delay(60_000)
            } else {
                delay(2_000)
            }
        }
    }
}
