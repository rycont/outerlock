package dev.rycont.outerlock

import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.URL
import java.nio.channels.FileChannel
import java.nio.file.Files
import java.nio.file.StandardCopyOption.*
import java.nio.file.StandardOpenOption.*
import java.nio.file.attribute.PosixFilePermissions
import java.time.Instant
import java.time.LocalTime
import java.time.ZoneId

/** One configured writer. The legacy shell timer must be stopped before APP mode. */
object NativeDesktopPolicy {
    data class TickResult(val locked: Boolean?, val note: String)
    private val engine by lazy { EntityDesktopEnforcer() }
    fun fetchLocked(statusUrl: String): Boolean? = readEntityState(EntityStateClient.readUrl(statusUrl))?.locked
    @Synchronized fun tick(statusUrl: String, network: Boolean = true): TickResult = engine.tick(statusUrl, network)
}

internal fun readHttp(url: String, token: String? = null): ByteArray? = runCatching {
    val c = URL(url).openConnection() as HttpURLConnection
    c.instanceFollowRedirects = false
    c.connectTimeout = 5_000
    c.readTimeout = 5_000
    if (!token.isNullOrBlank()) c.setRequestProperty("Authorization", "Bearer $token")
    try {
        if (c.responseCode != 200) return null
        c.inputStream.use { input ->
            val bytes = input.readNBytes(1_048_577)
            bytes.takeIf { it.size <= 1_048_576 }
        }
    } finally { c.disconnect() }
}.getOrNull()

internal data class LockSnapshot(val locked: Boolean, val revision: Long? = null)
internal fun readSnapshot(url: String): LockSnapshot? = runCatching {
    val bytes = readHttp(url) ?: return null
    val parsed = SignalParse.parse(bytes.toString(Charsets.UTF_8)) ?: return null
    val locked = parsed.locked
    val revision = parsed.revision
    LockSnapshot(locked, revision)
}.getOrNull()
internal fun readLocked(url: String): Boolean? = readSnapshot(url)?.locked

/** 설정된 신호판 주소(관례상 /status로 끝남)에서 공개 잠금 조회 주소(/lock)를 만든다.
 *  /status·/lock 어떤 꼬리든 origin만 남기고 /lock을 붙인다. */
internal fun lockReadUrl(signalUrl: String): String =
    signalUrl.trimEnd('/').removeSuffix("/status").removeSuffix("/lock") + "/lock"

internal data class DesktopPaths(
    val home: File = File(System.getProperty("user.home")),
    val config: File = File(System.getenv("XDG_CONFIG_HOME")?.takeIf { it.isNotBlank() }
        ?: File(home, ".config").path),
    val cache: File = File(System.getenv("XDG_CACHE_HOME")?.takeIf { it.isNotBlank() }
        ?: File(home, ".cache").path),
) {
    val policy = File(config, "outerlock-pluck.rules")
    val engaged = File(cache, "outerlock.engaged")
    val status = File(cache, "outerlock.status")
    val override = File(home, "jail-override")
    val token = File(config, "outerlock.token")
    val netRules = File(cache, "outerlock.net-rules")
    val noonLatch = File(cache, "outerlock.noon-released")
    val remote = File(cache, "outerlock.remote-state")
}

/** Injected boundaries permit offline tests without changing server/device lock state. */
internal class DesktopEnforcer(
    private val paths: DesktopPaths = DesktopPaths(),
    private val now: () -> Instant = { Instant.now() },
    private val zone: ZoneId = ZoneId.systemDefault(),
    private val statusRead: (String) -> LockSnapshot? = ::readSnapshot,
    private val rulesRead: (String, String) -> ByteArray? = { url, token -> readHttp(url, token) },
    private val networkEnforcerAvailable: () -> Boolean = ::nativeNetworkEnforcerAvailable,
    private val guards: () -> Unit = { PnpmGuards(paths.home, paths.cache).maintain(); VibeGuards(paths.home, paths.cache).maintain() },
    private val reaper: LockTransitionReaper = LockTransitionReaper(File(paths.cache, "outerlock.vp-pending")),
    private val accessTick: (() -> VerifiedToolSelection?)? = null,
    private val targetReapers: ToolReaperCoordinator? = null,
    private val accessAfterApply: ((LockSnapshot) -> VerifiedToolSelection)? = null,
    private val accessSafetyRelease:(()->Unit)?=null,
    private val effectivePluck:((LockSnapshot,Set<String>)->Set<String>)?=null,
    private val targetsUrl: String = System.getenv("OUTERLOCK_TARGETS_URL")
        ?: "https://outerlock.rycont.workers.dev/targets/pluck.txt",
) {
    @Synchronized fun tick(statusUrl: String, network: Boolean = true): NativeDesktopPolicy.TickResult {
        paths.cache.mkdirs()
        FileChannel.open(File(paths.cache, "outerlock.enforcer.lock").toPath(), CREATE, WRITE).use { channel ->
            val lock = runCatching { channel.tryLock() }.getOrNull()
                ?: return result(null, "PC 차단 확인이 이미 실행 중")
            lock.use { return tickOwned(statusUrl, network) }
        }
    }

    private fun tickOwned(statusUrl: String, network: Boolean): NativeDesktopPolicy.TickResult {
        val guardProblem = runCatching { guards() }.exceptionOrNull()
        // Local safety valves must not wait for a dead remote endpoint.
        // 2026-12-09: 정오 밸브는 서버가 죽었거나 안 닿을 때를 위한 안전장치다.
        // 서버가 응답하고 여전히 locked이면 밸브를 열지 않고, 이전에 써 둔 래치도 걷는다.
        val noonPast = pastNoon()
        // 판정은 GateDecision.noonValve(공통 순수 규칙). 서버 읽기는 판정이 필요할 때만 한다.
        val overrideNow = paths.override.exists()
        val serverNow = if (noonPast && !overrideNow) statusRead(statusUrl)?.let { DecisionSignal(it.locked, it.revision) } else null
        val valve = noonValve(ValveInput(
            noonPast = noonPast, overridePresent = overrideNow, server = serverNow,
            latchExists = paths.noonLatch.exists(), latchRevision = null,
            lastAcceptedRevision = runCatching { lastRemote()?.revision }.getOrNull(),
        ))
        if (valve.clearLatch) {
            check(paths.noonLatch.delete()) { "noon latch removal failed" }
        }
        if (valve.writeLatch) {
            atomicWrite(paths.noonLatch, JSONObject().put("schema",1).put("revision",valve.latchRevisionToWrite ?: JSONObject.NULL).toString().toByteArray())
        }
        val forced = valve.open
        val refreshed = if (forced || !network) true else refreshRules()
        if (!networkEnforcerAvailable()) return result(null, "PC 차단 집행 실패 · 집행 수단 없음")
        if (!paths.policy.isFile) return result(null, "PC 차단 집행 실패 · 규칙 파일 없음")
        val readUrl = lockReadUrl(statusUrl)
        val remote = if (forced) null else try { if (network) acceptedSnapshot(readUrl) else lastRemote() } catch (_: Exception) {
            return result(null,"저장된 잠금 세대 오류 · PC 상태 유지, 검증된 복구 필요")
        }
        if (paths.noonLatch.exists() && remote != null) {
            val latchRevision = runCatching {
                val json = JSONObject(paths.noonLatch.readText())
                if (json.optInt("schema") != 1 || json.isNull("revision")) null else json.getLong("revision")
            }.getOrNull()
            if (shouldClearLatchAfterAccept(true, DecisionSignal(remote.locked, remote.revision), latchRevision)) {
                check(paths.noonLatch.delete()) { "noon latch removal failed" }
            }
        }
        val desired = when (desiredLock(remote?.let { Accept.Accepted(DecisionSignal(it.locked, it.revision)) }, forced || paths.noonLatch.exists())) {
            Desired.LOCK -> true
            Desired.UNLOCK -> false
            Desired.KEEP -> return result(null, "신호판 확인 실패 · PC 차단은 그대로")
        }
        if (!desired) runCatching { if(targetReapers!=null)targetReapers.cancelAll() else reaper.cancel() }.onFailure { println("[Outerlock] vp/pnpm 대기 취소 실패: ${it.message}") }
        // Candidate hook is absent in normal installs. Partial access never changes
        // the global decision or unrelated network rules. On failure, apply the full baseline and withhold the receipt.
        val full = rules(paths.policy)
        // Derive effective rules before publishing. A selected site never flaps through a full block each tick.
        // On unavailable/invalid selected policy, restore the full managed baseline and withhold selected receipts.
        val current = if(desired && effectivePluck!=null) runCatching {
            requireNotNull(effectivePluck).invoke(requireNotNull(remote),full.toSet()).toList()
        }.onFailure { println("[Outerlock] selected site policy unavailable: ${it.javaClass.simpleName}") }.getOrElse { full } else full
        writeIfChanged(paths.netRules, if (desired) ruleBytes(current) else byteArrayOf())
        // A globally-open policy can leave both per-tool files unlocked. Drop
        // that pointer BEFORE publishing a new global lock, so an unavailable
        // access endpoint cannot reuse yesterday's selected-open files.
        val priorGlobal = runCatching { paths.status.readText().trim().substringAfter(' ') }.getOrNull()
        if(desired && priorGlobal!="locked") accessSafetyRelease?.invoke()
        // Publish the current global boundary before wrapper readback. Otherwise
        // yesterday's unlocked marker could bypass a newly blocked tool.
        atomicWrite(paths.status, "${now().epochSecond} ${if (desired) "locked" else "unlocked"}\n".toByteArray())
        if(!desired) accessSafetyRelease?.invoke()
        // Selected receipts run only after the native network snapshot is published.
        // Safety unlock never waits for the optional paid-access endpoint.
        val access = if(!desired && (forced || paths.noonLatch.exists() || remote==null)) null
            else runCatching { accessAfterApply?.invoke(requireNotNull(remote)) ?: accessTick?.invoke() }
                .onFailure { println("[Outerlock] selected verification failed: ${it.javaClass.simpleName}: ${it.message}") }.getOrNull()
        if (desired && (accessAfterApply != null || accessTick != null) && access == null)
            // The default (full) block above already applied; only the partial-release receipt is missing.
            // Report the certain global lock state so the tray does not stay gray; the note keeps the failure distinct.
            return result(desired, "기본 차단 적용됨 · 부분 해제 확인 실패, 영수증 없음")
        atomicWrite(paths.status, "${now().epochSecond} ${if (desired) "locked" else "unlocked"}\n".toByteArray())
        if (desired) {
            if (!paths.engaged.exists()) {
                // 예약 기록이 실패하면 engaged를 남기지 않아 다음 틱에 새 잠금으로 다시 시도한다.
                runCatching {
                    if (targetReapers != null && access != null) targetReapers.reconcile(access)
                    else reaper.onNewLock()
                }.onFailure {
                    return result(true, "PC 차단 규칙 적용됨 · vp/pnpm 종료 예약 실패, 다음 틱 재시도(${it.message})")
                }
                atomicWrite(paths.engaged, "${now().epochSecond}\n".toByteArray())
            }
        } else {
            check(!paths.engaged.exists() || paths.engaged.delete()) { "engaged record removal failed" }
        }
        // Due pending work runs on local maintenance too. Each target still needs a fresh same-revision server check.
        if (desired && !forced) runCatching {
            if (targetReapers != null && access != null) {
                targetReapers.reconcile(access)
                targetReapers.check(access) { tool, generation ->
                    if (paths.override.exists() || paths.noonLatch.exists()) return@check false
                    if (reaperStillLocked(readUrl, remote?.revision) != true) return@check null
                    val fresh = accessTick?.invoke() ?: return@check null
                    if (fresh.revision != generation) null else tool in fresh.blocked
                }
            } else reaper.check { reaperStillLocked(readUrl, remote?.revision) }
        }.onFailure { println("[Outerlock] vp/pnpm 확인 실패: ${it.message}") }
        val suffix = (if (guardProblem == null) "" else " · pnpm 가드 유지 실패") +
            (if (refreshed) "" else " · 목록 갱신 실패, 이전 규칙 사용")
        return result(desired, (if (desired) "PC 차단 규칙 적용됨" else "PC 차단 해제됨") + suffix)
    }

    /** 종료 직전 재확인: override/정오 밸브(이 회차 engaged 기준)가 없고, 캐시 우회(?n=) 라이브 /lock이 같은 세대로 잠김. 읽기 실패는 null. */
    internal fun reaperStillLocked(statusUrl: String, revision: Long?): Boolean? {
        if (paths.override.exists()) return false
        val bust = statusUrl + (if ('?' in statusUrl) "&" else "?") + "n=" + System.nanoTime()
        val snap = statusRead(bust)
        // 정오 이후에도 서버가 응답하며 locked이면 밸브는 닫혀 있다. 그 외(못 읽음/unlocked)는 밸브 열림.
        if (pastNoon() && snap?.locked != true) return false
        return snap?.let { it.locked && it.revision == revision }
    }

    /** 마지막으로 받아들인 원격 잠금 세대. 아직 한 번도 못 읽었으면 null. */
    fun acceptedRevision(): Long? = runCatching { lastRemote()?.revision }.getOrNull()

    private fun lastRemote(): LockSnapshot? {
        if (!paths.remote.exists()) return null
        val json = JSONObject(paths.remote.readText())
        val locked = json.get("locked") as? Boolean ?: error("invalid stored remote boolean")
        val revision = if (json.has("revision")) json.getLong("revision") else null
        check(revision == null || revision in 0..9_007_199_254_740_991L) { "invalid stored revision" }
        return LockSnapshot(locked, revision)
    }
    private fun acceptedSnapshot(url: String): LockSnapshot? {
        val next = statusRead(url) ?: return null
        val prior = lastRemote()
        when (acceptSignal(prior?.revision, prior?.locked, DecisionSignal(next.locked, next.revision), RevisionlessPolicy.REJECT_WHEN_PRIOR)) {
            is Accept.Accepted -> {}
            Accept.Conflict -> error("conflicting lock revision")
            else -> return null
        }
        val json = JSONObject().put("locked", next.locked)
        next.revision?.let { json.put("revision",it) }
        writeIfChanged(paths.remote,json.toString().toByteArray())
        return next
    }

    private fun writeIfChanged(file: File, bytes: ByteArray) {
        if (!file.isFile || !file.readBytes().contentEquals(bytes)) atomicWrite(file, bytes)
    }
    private fun rules(file: File): List<String> = file.readLines().map { it.trim() }.filter { it.isNotEmpty() }.distinct()
    private fun ruleBytes(lines: List<String>) = (if (lines.isEmpty()) "" else lines.joinToString("\n", postfix = "\n")).toByteArray()
    private fun refreshRules(): Boolean {
        if (!paths.token.isFile) return false
        return runCatching {
            val permissions = Files.getPosixFilePermissions(paths.token.toPath())
            require(permissions.none { it.name.startsWith("GROUP_") || it.name.startsWith("OTHERS_") }) { "read token permissions too broad" }
            val token = paths.token.readText().trim()
            if (token.isEmpty()) return false
            val bytes = rulesRead(targetsUrl, token) ?: return false
            if (bytes.isEmpty()) return false
            if (!paths.policy.isFile || !paths.policy.readBytes().contentEquals(bytes)) atomicWrite(paths.policy, bytes)
            true
        }.getOrDefault(false)
    }

    internal fun pastNoon(): Boolean {
        val entered = runCatching { paths.engaged.readText().trim().toLong() }.getOrNull() ?: return false
        val date = Instant.ofEpochSecond(entered).atZone(zone).toLocalDate()
        var deadline = date.atTime(LocalTime.NOON).atZone(zone).toEpochSecond()
        if (entered >= deadline) deadline = date.plusDays(1).atTime(LocalTime.NOON).atZone(zone).toEpochSecond()
        return now().epochSecond >= deadline
    }

    private fun result(locked: Boolean?, note: String) = NativeDesktopPolicy.TickResult(locked, note)
}

internal fun atomicWrite(file: File, bytes: ByteArray, executable: Boolean = false) {
    val parent = file.parentFile.toPath()
    Files.createDirectories(parent)
    val tmp = Files.createTempFile(parent, ".outerlock-", ".tmp")
    try {
        Files.write(tmp, bytes)
        Files.setPosixFilePermissions(tmp, PosixFilePermissions.fromString(if (executable) "rwxr-xr-x" else "rw-------"))
        Files.move(tmp, file.toPath(), ATOMIC_MOVE, REPLACE_EXISTING)
    } finally { Files.deleteIfExists(tmp) }
}

internal fun nativeNetworkEnforcerAvailable(): Boolean = File("/usr/lib/outerlocknet.so").isFile

/** Compare the first-party published snapshot exactly; never attest to an absent or stale file. */
internal fun readBackNetworkRules(file: File, expected: Set<String>): Set<String>? = runCatching {
    if (!file.isFile || file.length() > 1_048_576) return null
    val rules = file.readLines().filter { it.isNotBlank() }
    rules.toSet().takeIf { it.size == rules.size && it == expected }
}.getOrNull()
