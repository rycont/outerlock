package dev.rycont.outerlock

import java.io.File
import java.nio.file.Files
import java.time.Instant
import java.time.ZoneId

/** Regression for the gray tray: when default blocking applied but selected
 * (partial release) verification failed, the tick must still report the global
 * lock state. Display (tray) reads only `locked`; the receipt failure stays in `note`. */
fun main() {
    val root = Files.createTempDirectory("tray-state-tick").toFile()
    try {
        val paths = DesktopPaths(root, File(root, "config").also { it.mkdirs() }, File(root, "cache").also { it.mkdirs() })
        paths.policy.writeText("block example.invalid\n")
        paths.remote.writeText("{\"locked\":true,\"revision\":7}")
        val enforcer = DesktopEnforcer(
            paths = paths,
            now = { Instant.parse("2026-12-12T04:00:00Z") },
            zone = ZoneId.of("Asia/Seoul"),
            statusRead = { LockSnapshot(true, 7) },
            networkEnforcerAvailable = { true },
            guards = {},
            accessAfterApply = { error("selected policy unavailable") },
        )
        val res = enforcer.tick("https://local.invalid/status", network = false)
        ok(res.locked == true, "default block applied + selected verification failed: tick still reports locked, got ${res.locked}")
        ok(res.note.contains("부분 해제 확인 실패"), "receipt failure stays visible in note, got: ${res.note}")
        ok(readBackNetworkRules(paths.netRules, setOf("block example.invalid")) != null, "full network baseline published before reporting")
        ok(paths.status.readText().trim().endsWith("locked"), "published global boundary is locked")
        println("PASS trayState_selectedVerificationFailure")
    } finally { root.deleteRecursively() }
}
