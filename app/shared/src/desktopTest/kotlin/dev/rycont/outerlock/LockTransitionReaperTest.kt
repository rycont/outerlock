package dev.rycont.outerlock

import java.io.File

internal fun ok(b: Boolean, m: String) { check(b) { "FAIL $m" } }
internal const val H = "/home/u"
internal const val me = 500L
internal class Env {
    val f = File.createTempFile("vp-pending", ".json").also { it.delete() }
    var up = 1000L; var boot = "b1"
    var procs = listOf<ProcInfo>()
    var notifyOk = true; var scanFails = false
    var sig: (Long) -> Sig = { Sig.SIGNALED_GONE }
    var locked: () -> Boolean? = { true }
    val msgs = mutableListOf<String>(); val sent = mutableListOf<Pair<Long, String>>()
    fun r(file: File = f) = LockTransitionReaper(file, H, { up }, { boot }, { if (scanFails) error("scan") else procs }, 1L, me,
        { msgs += it; notifyOk }, { t, s, _ -> sent += t.pid to s; sig(t.pid) })
    fun chk(r: LockTransitionReaper = r()) = r.check { locked() }
}
internal fun pi(pid: Long, start: Long, vararg a: String, uid: Long = me, exe: String = "", script: String? = null) = ProcInfo(pid, start, uid, a.toList(), exe, script)
internal val VPBIN = "$H/.local/share/vite-plus/1.7.0/bin/vp"
internal val PNPMJS = "$H/.local/share/vite-plus/package_manager/pnpm/12.18.0/pnpm/bin/pnpm.cjs"
internal val vp = pi(10, 100, "/x/vp", "dev", exe = VPBIN)
internal val pnpm = pi(20, 200, "node", PNPMJS, "dev", exe = "/n/node", script = PNPMJS)

internal val tests = listOf<Pair<String, () -> Unit>>(
    "targetMatching" to {
        val e = Env().r()
        val sel = e.select(listOf(vp, pnpm,
            pi(1,1,"node","-e","exec('pnpm')", exe="/n/node"), pi(2,1,"sh","-c","vp dev", exe="/bin/sh"),
            pi(3,1,"node","server.js","--name=pnpm", exe="/n/node", script="$H/proj/server.js"),
            pi(4,1,"node","-r","x",PNPMJS, exe="/n/node"), pi(5,1,"firefox","vp", exe="/usr/bin/firefox"),
            pi(6,1,"vp", exe=VPBIN, uid=0), pi(7,1,"node","/a/vpx.js", exe="/n/node", script="/a/vpx.js"),
            pi(8,1,"vp", exe="/tmp/evil/vp"), pi(9,1,"pnpm", exe="/tmp/pnpm"),
            pi(11,1,"node","$H/p/node_modules/vite-plus/bin/vp","fmt", exe="/n/node", script="$H/p/node_modules/vite-plus/bin/vp"),
            pi(12,1,"node","/tmp/x/node_modules/vite-plus/bin/vp", exe="/n/node", script="/tmp/x/node_modules/vite-plus/bin/vp"),
            pi(13,1,"node","pnpm.cjs", exe="/n/node", script="/tmp/work/pnpm.cjs"),
            pi(14,1,"node","/a/vp", exe="/n/node", script="/a/vp"),
            pi(30,1,"$H/.local/share/vite-plus/package_manager/pnpm/12.16.1/pnpm/bin/pnpm.native","runtest", exe="$H/.local/share/vite-plus/package_manager/pnpm/12.16.1/pnpm/bin/pnpm.native"),
            pi(31,1,"/tmp/x/pnpm.native", exe="/tmp/x/.local/share/vite-plus/package_manager/pnpm/1/pnpm/bin/pnpm.native"),
            pi(32,1,"pnpm.native", exe="/usr/local/share/vite-plus/package_manager/pnpm/1/pnpm/bin/pnpm.native"),
            pi(33,1,"pnpm.native", exe="$H/.local/share/vite-plus/package_manager/pnpm/1/pnpm/bin/sub/pnpm.native"),
            pi(34,1,"pnpm.native", exe="$H/.local/share/vite-plus/package_manager/pnpm/1/other/bin/pnpm.native"),
            pi(35,1,"$H/.local/share/vite-plus/package_manager/pnpm/12.18.0/pnpm/bin/pnpm.native", exe="$H/.local/share/vite-plus/package_manager/pnpm/12.18.0/pnpm/bin/pnpm.native", uid=0),
            pi(36,1,"x", exe="$H/.local/share/vite-plus/package_manager/pnpm/12.18.0/pnpm/bin/pnpm.native.bak")))
        ok(sel.map { it.pid }.toSet() == setOf(10L, 20L, 11L, 30L), "matching got ${sel.map{it.pid}}")
    },
    "warningNamesCommands" to {
        val e = Env(); e.procs = listOf(pi(30, 5, "node", "$H/p/node_modules/vite-plus/bin/vp", "fmt", "--lsp", exe = "/n/node", script = "$H/p/node_modules/vite-plus/bin/vp"), pnpm); e.r().onNewLock()
        val m = e.msgs.single(); ok(m.contains("vp(pid 30:") && m.contains("fmt --lsp") && m.contains("pnpm(pid 20:") && m.contains("총 2개"), m)
    },
    "descendantsNotTargets" to {
        val e = Env(); e.procs = listOf(vp, pi(15, 101, "node", "vite.js", exe="/n/node", script="$H/vite.js")); e.r().onNewLock()
        e.up += 301; e.chk(); ok(e.sent.map { it.first } == listOf(10L), "only vp ${e.sent}")
    },
    "pendingWriteFailureThrows" to {
        val e = Env(); e.procs = listOf(vp)
        ok(runCatching { e.r(File("/nonexistent-dir/x.json")).onNewLock() }.isFailure, "write failure surfaced")
        ok(e.msgs.isEmpty(), "no warning without a record")
    },
    "scanErrorSurfaces" to { val e = Env(); e.scanFails = true; ok(runCatching { e.r().onNewLock() }.isFailure, "scan err surfaced") },
    "enrollmentIdempotent" to {
        val e = Env(); e.procs = listOf(vp); e.r().onNewLock(); val before = e.f.readText(); e.up += 100
        e.r().onNewLock(); ok(e.f.readText() == before, "re-enroll keeps clock/state"); ok(e.msgs.size == 1, "no second warning")
    },
    "notifyFailureNoKillClockStartsAtDelivery" to {
        val e = Env(); e.procs = listOf(vp); e.notifyOk = false; e.r().onNewLock(); e.up += 900; e.chk()
        ok(e.sent.isEmpty(), "no signal without delivered warning")
        e.notifyOk = true; e.up += 10; e.chk(); ok(e.sent.isEmpty(), "delivery tick no signal")
        e.up += 299; e.chk(); ok(e.sent.isEmpty(), "within 300s of delivery"); e.up += 2; e.chk(); ok(e.sent.size == 1, "after 300s")
    },
    "termThenKillAcrossTicksNoSleep" to {
        val e = Env(); e.procs = listOf(vp); e.r().onNewLock(); e.sig = { Sig.SIGNALED_ALIVE }; e.up += 301; e.chk()
        ok(e.sent == listOf(10L to "SIGTERM"), "term first"); e.up += 3; e.chk(); ok(e.sent.size == 1, "no kill before 5s")
        e.up += 3; e.chk(); ok(e.sent.last() == (10L to "SIGKILL"), "kill on later tick"); ok(e.f.exists(), "still pending while alive")
        e.sig = { Sig.SIGNALED_GONE }; e.up += 6; e.chk(); ok(!e.f.exists(), "cleared after confirmed gone")
    },
    "countsDistinguishGoneFromSignaled" to {
        val e = Env(); e.procs = listOf(vp, pnpm); e.r().onNewLock(); e.up += 301; e.msgs.clear()
        e.sig = { if (it == 10L) Sig.IDENTITY_CHANGED else Sig.SIGNALED_GONE }; e.chk()
        ok(e.msgs.single().contains("종료 1개") && e.msgs.single().contains("이미 종료/교체돼 신호 안 보냄 1개"), e.msgs.toString())
        ok(e.sent.map { it.first } == listOf(10L, 20L), "both attempted via identity route")
    },
    "unreadableAndUnavailableFailClosed" to {
        val e = Env(); e.procs = listOf(vp); e.r().onNewLock(); e.up += 301; e.msgs.clear()
        e.sig = { Sig.UNREADABLE }; e.chk(); ok(e.f.exists() && e.msgs.isEmpty(), "unreadable kept, no claim")
        e.sig = { Sig.UNAVAILABLE }; e.chk(); ok(e.f.exists() && e.msgs.isEmpty(), "pidfd unavailable fails closed")
    },
    "relockCheckPerTargetAbortsWithoutSignals" to {
        val e = Env(); e.procs = listOf(vp, pnpm); e.r().onNewLock(); e.up += 301
        var n = 0; e.locked = { n++; n == 1 } // 첫 대상 통과 후 풀림
        e.chk(); ok(e.sent.size == 1, "second target not signaled after unlock"); ok(!e.f.exists(), "cancelled")
    },
    "unconfirmableLockKeepsRecordNoSignal" to {
        val e = Env(); e.procs = listOf(vp); e.r().onNewLock(); e.up += 301; e.locked = { null }; e.chk()
        ok(e.sent.isEmpty() && e.f.exists(), "null keeps record")
    },
    "cancelAndRebootDrop" to {
        val e = Env(); e.procs = listOf(vp); e.r().onNewLock(); e.r().cancel(); ok(!e.f.exists(), "cancel removes")
        e.r().onNewLock(); e.boot = "b2"; e.up += 301; e.chk(); ok(e.sent.isEmpty() && !e.f.exists(), "other boot dropped")
    },
    "corruptStateDiscarded" to { val e = Env(); e.f.writeText("{bad"); e.chk(); ok(e.sent.isEmpty() && !e.f.exists(), "corrupt dropped") },
    "realPidfdRoute" to {
        val p = ProcessBuilder("sleep", "600").start(); val pid = p.pid()
        val start = File("/proc/$pid/stat").readText().let { it.substring(it.lastIndexOf(')') + 2).split(' ')[19].toLong() }
        val exe = java.nio.file.Files.readSymbolicLink(File("/proc/$pid/exe").toPath()).toString()
        fun t(st: Long, e: String, sc: String = "") = LockTransitionReaper.Target(pid, st, "vp", -1, e, sc)
        ok(LockTransitionReaper.pidfdSignal(t(start + 1, exe), "SIGTERM", 200) == Sig.IDENTITY_CHANGED, "start mismatch no signal")
        ok(LockTransitionReaper.pidfdSignal(t(start, "/usr/bin/other"), "SIGTERM", 200) == Sig.IDENTITY_CHANGED, "exe changed (exec) no signal")
        ok(LockTransitionReaper.pidfdSignal(t(start, exe, "/x/node_modules/vite-plus/bin/vp"), "SIGTERM", 200) == Sig.IDENTITY_CHANGED, "script mismatch no signal")
        ok(p.isAlive, "mismatches left process alone")
        ok(LockTransitionReaper.pidfdSignal(t(start, exe), "SIGTERM", 1000) == Sig.SIGNALED_GONE, "signaled and gone")
        p.waitFor()
        ok(LockTransitionReaper.pidfdSignal(t(start, exe), "SIGTERM", 200) == Sig.GONE, "gone pid")
    },
    "endToEndOwnedHarmlessVpUnderTempHome" to {
        val home = java.nio.file.Files.createTempDirectory("fakehome").toFile()
        val bin = File(home, ".local/share/vite-plus/1.7.0/bin").also { it.mkdirs() }
        val vpCopy = File(bin, "vp"); File("/usr/bin/sleep").copyTo(vpCopy); vpCopy.setExecutable(true)
        val proc = ProcessBuilder(vpCopy.path, "600").start()
        val decoy = File(home, "decoy/vp").also { it.parentFile.mkdirs() }; File("/usr/bin/sleep").copyTo(decoy); decoy.setExecutable(true)
        val decoyProc = ProcessBuilder(decoy.path, "600").start()
        try {
            var up = 5000L; val msgs = mutableListOf<String>()
            val pend = File.createTempFile("e2e", ".json").also { it.delete() }
            fun r() = LockTransitionReaper(pend, home.path, { up }, { "b" }, LockTransitionReaper.Companion::scanProc, 1L, LockTransitionReaper.currentUid(), { msgs += it; true })
            r().onNewLock()
            ok(pend.exists() && JSONObjectCount(pend) == 1, "only the real-path vp enrolled, decoy ignored")
            up += 301; r().check { true }
            proc.waitFor(3, java.util.concurrent.TimeUnit.SECONDS)
            ok(!proc.isAlive, "owned vp terminated via pidfd route"); ok(decoyProc.isAlive, "lookalike untouched")
            ok(!pend.exists(), "record cleared"); ok(msgs.last().contains("종료 1개"), msgs.toString())
        } finally { proc.destroyForcibly(); decoyProc.destroyForcibly(); home.deleteRecursively() }
    },
    "enforcerStillLockedSemantics" to {
        val d = java.nio.file.Files.createTempDirectory("ep").toFile()
        val paths = DesktopPaths(d, File(d, "c").also { it.mkdirs() }, File(d, "k").also { it.mkdirs() })
        val zone = java.time.ZoneId.of("UTC")
        fun at(h: Int, day: Int = 23) = java.time.ZonedDateTime.of(2026, 11, day, h, 0, 0, 0, zone).toInstant()
        var nowI = at(16); var snap: LockSnapshot? = LockSnapshot(true, 7L); val urls = mutableListOf<String>()
        val enf = DesktopEnforcer(paths, { nowI }, zone, { u -> urls += u; snap }, networkEnforcerAvailable = { true })
        paths.engaged.writeText("${at(16).epochSecond}\n")
        ok(enf.reaperStillLocked("https://x/lock", 7L) == true, "afternoon relock same day not cancelled")
        ok(urls.single().startsWith("https://x/lock?n="), "cache-busted live read: ${urls}")
        nowI = at(11, 24); ok(enf.reaperStillLocked("https://x/lock", 7L) == true, "next morning before noon")
        nowI = at(12, 24); ok(enf.reaperStillLocked("https://x/lock", 7L) == true, "after next noon, server still locked -> valve shut")
        snap = null; ok(enf.reaperStillLocked("https://x/lock", 7L) == false, "after next noon, server unreachable -> valve open (fail-open) -> false")
        snap = LockSnapshot(true, 7L)
        nowI = at(16); ok(enf.reaperStillLocked("https://x/lock", 8L) == false, "revision changed -> false")
        snap = LockSnapshot(false, 7L); ok(enf.reaperStillLocked("https://x/lock", 7L) == false, "unlocked -> false")
        snap = null; ok(enf.reaperStillLocked("https://x/lock", 7L) == null, "read failure -> null")
        snap = LockSnapshot(true, 7L); paths.override.parentFile.mkdirs(); paths.override.writeText("1")
        ok(enf.reaperStillLocked("https://x/lock", 7L) == false, "override -> false"); d.deleteRecursively()
    },
)
fun main() { tests.forEach { (n, f) -> f(); println("PASS $n") } }

internal fun JSONObjectCount(f: File) = org.json.JSONObject(f.readText()).getJSONArray("targets").length()
internal val extra = Unit
