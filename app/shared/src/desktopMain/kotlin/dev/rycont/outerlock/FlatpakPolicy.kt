package dev.rycont.outerlock

import java.nio.file.Files
import java.nio.file.LinkOption.NOFOLLOW_LINKS
import java.nio.file.Path
import java.nio.file.StandardCopyOption.ATOMIC_MOVE
import java.nio.file.StandardCopyOption.REPLACE_EXISTING
import java.nio.file.attribute.PosixFilePermissions
import java.time.Instant
import java.util.UUID

/** Publishes data only. The Flatpak cannot claim that a host consumer applied it. */
internal class FlatpakPolicy(
    private val directory: Path,
    private val read: (String) -> EntityState? = ::readEntityState,
    private val now: () -> Instant = Instant::now,
    private val onResult: (Result) -> Unit = {},
) {
    data class Result(val locked: Boolean?, val note: String?)

    @Synchronized fun refresh(configuredUrl: String): Result {
        val result = runCatching {
            val state = read(EntityStateClient.readUrl(configuredUrl)) ?: error("Invalid policy response")
            publish(state)
            Result(state.locked, null)
        }.getOrElse { Result(null, "잠금 상태를 새로 확인하지 못했어요.") }
        onResult(result)
        return result
    }

    private fun publish(state: EntityState) {
        // The server's historical group name is a wire selector.
        val selectedRules = state.ids(EntityKind.Network, "pluck").distinct()
        // Legacy import directives are not interpreted by either first-party reader.
        val network = selectedRules.filterNot(LEGACY_IMPORT::matches)
        require(network.size <= 512 && network.all { RULE.matches(it) })
        val rules = network.joinToString("\n", postfix = if (network.isEmpty()) "" else "\n")
        require(rules.toByteArray(Charsets.UTF_8).size <= 65_535)
        // /locked is already the effective server set, including partial releases.
        // Publish only final decisions; consumers never derive state from timestamps.
        val names = state.ids(EntityKind.CLI).distinct().sorted()
        require(names.size <= 256 && names.all(CLI_NAME::matches))
        val denied = names.joinToString("\n", postfix = if (names.isEmpty()) "" else "\n")
        val status = if (state.locked) "locked" else "unlocked"
        Files.createDirectories(directory)
        require(Files.isDirectory(directory, NOFOLLOW_LINKS))
        Files.setPosixFilePermissions(directory, OWNER_DIR)
        val current = directory.resolve("current")
        val previousName = if (Files.isSymbolicLink(current)) Files.readSymbolicLink(current).toString() else null
        require(previousName == null || GENERATION.matches(previousName))
        if (previousName != null) {
            val previous = directory.resolve(previousName)
            if (Files.isDirectory(previous, NOFOLLOW_LINKS) &&
                runCatching {
                    Files.readString(previous.resolve("outerlock.net-rules")) == rules &&
                    Files.readString(previous.resolve("outerlock.status")).trim().substringAfter(' ') == status &&
                    Files.readString(previous.resolve("outerlock.exec-deny")) == denied
                }.getOrDefault(false)
            ) return
        } else require(!Files.exists(current, NOFOLLOW_LINKS))

        val name = "gen-${UUID.randomUUID()}"
        val staging = directory.resolve(name)
        val pending = directory.resolve(".next-$name")
        Files.createDirectory(staging, PosixFilePermissions.asFileAttribute(OWNER_DIR))
        val stamp = now().epochSecond
        try {
            write(staging.resolve("outerlock.status"), "$stamp $status\n")
            write(staging.resolve("outerlock.net-rules"), rules)
            write(staging.resolve("outerlock.exec-deny"), denied)
            Files.createSymbolicLink(pending, Path.of(name))
            Files.move(pending, current, ATOMIC_MOVE, REPLACE_EXISTING)
        } catch (e: Exception) {
            runCatching { Files.deleteIfExists(pending) }
            runCatching { staging.toFile().deleteRecursively() }
            throw e
        }
        // Keep the previous immutable snapshots long enough for an in-flight consumer to finish.
        runCatching {
            Files.list(directory).use { entries ->
                entries.filter { GENERATION.matches(it.fileName.toString()) && Files.isDirectory(it, NOFOLLOW_LINKS) }
                    .filter { it.fileName.toString() != name && it.fileName.toString() != previousName }
                    .filter { Files.getLastModifiedTime(it, NOFOLLOW_LINKS).toInstant().isBefore(now().minusSeconds(86_400)) }
                    .forEach { it.toFile().deleteRecursively() }
            }
        }
    }

    private fun write(path: Path, contents: String) {
        Files.createFile(path, PosixFilePermissions.asFileAttribute(OWNER_FILE))
        Files.writeString(path, contents)
    }

    companion object {
        private val GENERATION = Regex("gen-[0-9a-f-]{36}")
        private val LEGACY_IMPORT = Regex("import [0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}")
        private val RULE = Regex("block (?:program [A-Za-z0-9_.+-]{1,63}|(?:https?://)?[A-Za-z0-9._~:/%+?&=,@!#-]{1,2048}(?: program [A-Za-z0-9_.+-]{1,63})?)")
        private val CLI_NAME = Regex("[A-Za-z0-9_+][A-Za-z0-9_.+-]{0,62}")
        private val OWNER_DIR = PosixFilePermissions.fromString("rwx------")
        private val OWNER_FILE = PosixFilePermissions.fromString("rw-------")
        fun dataDirectory(): Path = Path.of(checkNotNull(System.getenv("XDG_DATA_HOME")), "outerlock-policy")
    }
}
