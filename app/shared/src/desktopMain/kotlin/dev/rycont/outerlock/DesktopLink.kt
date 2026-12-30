package dev.rycont.outerlock

import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/** A burst keeps at most one queued runner; a hint during a run schedules a fresh read. */
internal class HintRunner(private val execute: (() -> Unit) -> Unit, private val tick: () -> Unit) {
    private val pending = AtomicBoolean(false)
    private val running = AtomicBoolean(false)
    fun hint() {
        pending.set(true)
        if (running.compareAndSet(false, true)) execute {
            try {
                do { pending.set(false); runCatching { tick() } } while (pending.get())
            } finally {
                running.set(false)
                if (pending.get()) hint()
            }
        }
    }
}

/** Heartbeats establish transport health; failed reconciliation always keeps fallback enabled. */
internal class LinkHealth(private val now: () -> Long = System::nanoTime) {
    @Volatile private var connected = false
    @Volatile private var lastInbound = 0L
    @Volatile private var reconciled = false
    fun opened() { connected = true; lastInbound = now(); reconciled = false }
    fun inbound() { lastInbound = now() }
    fun reconciled(ok: Boolean) { reconciled = ok }
    fun closed() { connected = false; reconciled = false }
    fun healthy(): Boolean = connected && reconciled && now() - lastInbound <= TimeUnit.SECONDS.toNanos(90)
}

/** Realtime hints only cause a fresh authenticated-policy/lock read by the sole writer. */
object DesktopLink {
    private val linkExecutor = Executors.newSingleThreadExecutor { r -> Thread(r, "outerlock-link").apply { isDaemon = true } }
    private val enforceExecutor = Executors.newSingleThreadExecutor { r -> Thread(r, "outerlock-enforce").apply { isDaemon = true } }
    private val started = AtomicBoolean(false)
    private val health = LinkHealth()
    fun healthy(): Boolean = health.healthy()
    fun recordReconciliation(ok: Boolean) = health.reconciled(ok)
    private val DEBUG = System.getenv("OUTERLOCK_LINK_DEBUG") != null
    private fun dbg(msg: String) { if (DEBUG) println("[DesktopLink] $msg") }

    fun start(statusUrl: String, flatpakTick: (() -> Boolean)? = null, onTick: (NativeDesktopPolicy.TickResult) -> Unit = {}) {
        if (!started.compareAndSet(false, true)) return
        val runner = HintRunner({ work -> enforceExecutor.execute(work) }) {
            runCatching {
                if (flatpakTick != null) {
                    health.reconciled(flatpakTick())
                    return@runCatching
                }
                if (System.getenv("OUTERLOCK_ENFORCE") != "0") {
                    val result = NativeDesktopPolicy.tick(statusUrl)
                    health.reconciled(result.locked != null)
                    println("[Outerlock] realtime: ${result.note}")
                    onTick(result)
                }
            }.onFailure { health.reconciled(false); println("[Outerlock] realtime enforcement failed: ${it.javaClass.simpleName}") }
        }
        linkExecutor.execute { loop(runner) }
    }

    private fun loop(runner: HintRunner) {
        var backoffMs = 5_000L
        while (!Thread.currentThread().isInterrupted) {
            var retryAfterMs = 0L
            val conn = runCatching { PublicLockEvents.open() }.getOrNull()
            if (conn != null) {
                try {
                    retryAfterMs = PublicLockEvents.retryAfterMs(conn) ?: 0L
                    if (PublicLockEvents.valid(conn)) {
                        health.opened()
                        conn.inputStream.buffered().use { input ->
                            PublicLockEvents.consume(input, onHeartbeat = {
                                health.inbound()
                                backoffMs = 5_000L
                            }) { runner.hint() }
                        }
                    }
                } catch (_: Exception) {
                    // A stale/no-response stream times out while the normal poll remains active.
                } finally { health.closed(); conn.disconnect() }
            }
            dbg("stream closed; retry in ${backoffMs}ms")
            if (!sleep(maxOf(backoffMs, retryAfterMs))) return
            backoffMs = (backoffMs * 2).coerceAtMost(300_000)
        }
    }

    private fun sleep(ms: Long): Boolean = try { Thread.sleep(ms); true }
        catch (_: InterruptedException) { Thread.currentThread().interrupt(); false }
}
