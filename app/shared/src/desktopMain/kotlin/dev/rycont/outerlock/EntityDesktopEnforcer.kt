package dev.rycont.outerlock

import java.io.File
import java.nio.channels.FileChannel
import java.nio.file.Files
import java.nio.file.StandardCopyOption.*
import java.nio.file.StandardOpenOption.*
import java.time.Instant

/** The socket, manual refresh and timer all enter this single fetch-and-apply writer. */
internal class EntityDesktopEnforcer(
    private val paths: DesktopPaths = DesktopPaths(),
    private val now: () -> Instant = Instant::now,
    private val read: (String) -> EntityState? = ::readEntityState,
    private val networkEnforcerAvailable: () -> Boolean = ::nativeNetworkEnforcerAvailable,
    private val maintainGuards: () -> Unit = {
        VpSelectedGuard(paths.home, paths.cache).prepare()
        PnpmGuards(paths.home, paths.cache).maintain()
        VibeGuards(paths.home, paths.cache).maintain()
    },
) {
    private var last: EntityState? = null
    private val tools = setOf("vp", "pnpm")
    private val toolDirectory = File(paths.cache, "outerlock-tools")
    private val reaperDirectory = File(paths.cache, "outerlock-reapers")
    private val fallbackJournal = File(paths.cache, "outerlock.vp-pending")
    private val enrollment = ToolEnrollment(FileToolEpochStore(reaperDirectory))
    private val reapers by lazy {
        ReaperJournalMigration(fallbackJournal, reaperDirectory) { paths.engaged.exists() }.prepare()
            .mapValues { (tool, file) -> SingleToolReaperAdapter(LockTransitionReaper(file, home = paths.home.path), tool) }
    }

    @Synchronized fun tick(configuredUrl: String, network: Boolean): NativeDesktopPolicy.TickResult {
        paths.cache.mkdirs()
        FileChannel.open(File(paths.cache, "outerlock.enforcer.lock").toPath(), CREATE, WRITE).use { channel ->
            val lock = runCatching { channel.tryLock() }.getOrNull()
                ?: return result(null, "PC 차단 확인이 이미 실행 중")
            lock.use { return tickOwned(EntityStateClient.readUrl(configuredUrl), network) }
        }
    }

    private fun tickOwned(url: String, network: Boolean): NativeDesktopPolicy.TickResult {
        val override = paths.override.exists()
        val cached = last
        val mustRead = network || cached == null
        val fresh = if (mustRead && !override) read(url) else null
        // A failed read cannot open any target. The local owner override is explicit.
        val forced = override
        val state = if (forced) null else if (mustRead) fresh else cached
        if (!forced && state == null) return result(null, "신호판 확인 실패 · PC 차단은 그대로")
        val locked = state?.locked ?: false
        val current = state?.ids(EntityKind.Network, "pluck").orEmpty().distinct()
        val blocked = state?.ids(EntityKind.CLI).orEmpty().filter { it in tools }.toSet()
        if (!networkEnforcerAvailable())
            return result(null, "PC 차단 집행 실패 · 집행 수단 없음")
        updateIfChanged(paths.netRules, lines(current))
        if (locked) {
            // Drop stale v1 selected allowances before publishing a global lock.
            // Do not remove the pointer on an unchanged v2 tick.
            val pointer = File(toolDirectory, "current").toPath()
            val old = runCatching { Files.readSymbolicLink(pointer).toString() }.getOrNull()
            if (old?.startsWith("v2-") != true) Files.deleteIfExists(pointer)
            atomicWrite(paths.status, status(true))
        }
        val guardError = runCatching { maintainGuards() }.exceptionOrNull()
        writeToolPolicy(blocked)
        if (!locked) atomicWrite(paths.status, status(false))
        // Preserve existing warning state. Immediately before any signal, re-read
        // the authoritative policy for that tool; unknown is never eligibility.
        val reaperError = runCatching {
            reapers.forEach { (tool, reaper) ->
                enrollment.reconcile(tool, tool in blocked, reaper)
                if (tool in blocked) reaper.check {
                    if (paths.override.exists()) false else read(url)?.let { it.locked && tool in it.ids(EntityKind.CLI) }
                }
            }
        }.exceptionOrNull()
        if (locked && !paths.engaged.exists()) atomicWrite(paths.engaged, "${now().epochSecond}\n".toByteArray())
        if (!locked) Files.deleteIfExists(paths.engaged.toPath())
        last = state
        val note = (if (locked) "PC 차단 규칙 적용됨" else "PC 차단 해제됨") +
            (if (guardError == null) "" else " · 도구 차단 진입점 확인 실패") +
            (if (reaperError == null) "" else " · 실행 중 도구 정리 미확인")
        return result(if (guardError == null && reaperError == null) locked else null, note)
    }

    /** At most four immutable value directories, not a server or local revision counter. */
    private fun writeToolPolicy(blocked: Set<String>) {
        toolDirectory.mkdirs()
        val name = "v2-${if ("vp" in blocked) '1' else '0'}${if ("pnpm" in blocked) '1' else '0'}"
        val directory = File(toolDirectory, name).apply { mkdirs() }
        tools.forEach { tool ->
            val file = File(directory, tool)
            val want = if (tool in blocked) "locked" else "unlocked"
            if (file.takeIf(File::isFile)?.readText()?.trim()?.substringAfter(' ') != want)
                atomicWrite(file, "${now().epochSecond} $want\n".toByteArray())
        }
        val current = File(toolDirectory, "current").toPath()
        val target = java.nio.file.Path.of(name)
        if (runCatching { Files.readSymbolicLink(current) }.getOrNull() == target) return
        val pending = File(toolDirectory, ".v2-current.tmp").toPath()
        Files.deleteIfExists(pending)
        try {
            Files.createSymbolicLink(pending, target)
            Files.move(pending, current, ATOMIC_MOVE, REPLACE_EXISTING)
        } finally { Files.deleteIfExists(pending) }
    }

    private fun updateIfChanged(file: File, body: ByteArray) {
        if (!file.isFile || !file.readBytes().contentEquals(body)) atomicWrite(file, body)
    }
    private fun lines(items: List<String>) = items.distinct().joinToString("\n", postfix = if (items.isEmpty()) "" else "\n").toByteArray()
    private fun status(locked: Boolean) = "${now().epochSecond} ${if (locked) "locked" else "unlocked"}\n".toByteArray()
    private fun result(locked: Boolean?, note: String) = NativeDesktopPolicy.TickResult(locked, note)
}

internal fun readEntityState(url: String): EntityState? = readHttp(url)?.let { EntityStateClient.parse(it.toString(Charsets.UTF_8)) }
