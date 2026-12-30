package dev.rycont.outerlock

import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.nio.file.NoSuchFileException
import java.util.concurrent.TimeUnit

/**
 * 새 잠금이 걸리는 순간 실행 중이던 vp / pnpm 프로세스를 알리고, 경고가 전달된 뒤 5분이 지나도
 * 같은 프로세스가 살아 있고 신선한 신호로 여전히 잠겨 있으면 종료한다.
 *
 * 대상(현재 사용자 소유, 실제 경로로 확인): vite-plus 설치의 vp 바이너리(argv0=vp), node가 실행하는
 * node_modules/vite-plus/bin/vp, pnpm 패키지의 pnpm.cjs/mjs, 알려진 위치의 pnpm 바이너리, vite-plus package_manager의 pnpm.native.
 * argv0 이름만 같은 가짜는 대상이 아니다. 자손은 대상이 아니다.
 * 신원 = pid + /proc start ticks + boot_id. 신호는 pidfd(python3 헬퍼)로만 보낸다. 불가하면 닫힌 채 실패.
 * 시간은 /proc/uptime. 대기 상태는 tmp+rename+읽기검증 파일(fsync 아님)이고 부팅이 바뀌면 폐기.
 * TERM과 KILL은 서로 다른 틱에서 보낸다. 틱 안에서 잠들지 않는다.
 */
internal data class ProcInfo(val pid: Long, val start: Long, val uid: Long, val argv: List<String>, val exe: String = "", val script: String? = null)

internal sealed class Probe {
    object Gone : Probe()
    object Unreadable : Probe()
    data class Alive(val start: Long, val zombie: Boolean) : Probe()
}

internal enum class Sig { GONE, IDENTITY_CHANGED, SIGNALED_GONE, SIGNALED_ALIVE, UNREADABLE, UNAVAILABLE }

internal class LockTransitionReaper(
    private val pendingFile: File,
    private val home: String = System.getProperty("user.home"),
    private val elapsed: () -> Long = ::uptimeSeconds,
    private val bootId: () -> String = ::readBootId,
    private val scan: () -> List<ProcInfo> = ::scanProc,
    private val selfPid: Long = ProcessHandle.current().pid(),
    private val selfUid: Long = currentUid(),
    private val notify: (String) -> Boolean = ::notifySend,
    private val signal: (Target, String, Long) -> Sig = ::pidfdSignal,
    private val graceSeconds: Long = 300,
    private val killAfterSeconds: Long = 5,
) {
    internal class Target(val pid: Long, val start: Long, val name: String, val termAt: Long = -1, val exe: String = "", val script: String = "") {
        val tool: String get() = name.substringBefore("(")
    }
    internal class State(val boot: String, val notified: Boolean, val due: Long, val targets: List<Target>)

    /** 새 잠금 직후. 멱등: 같은 잠금 회차의 기록이 있으면 시계를 되돌리지 않는다. 실패는 예외. */
    @Synchronized fun onNewLock(blockedTools: Set<String> = setOf("vp", "pnpm")) {
        val existing = runCatching { if (pendingFile.isFile) load() else null }.getOrNull()
        if (existing != null && existing.boot == bootId()) { if (!existing.notified) warn(existing); return }
        val targets = select(scan()).filter { it.tool in blockedTools }
        if (targets.isEmpty()) { check(!pendingFile.exists() || pendingFile.delete()) { "pending removal failed" }; return }
        val st = State(bootId(), false, -1, targets)
        persist(st)
        warn(st)
    }

    @Synchronized fun cancel() { check(!pendingFile.exists() || pendingFile.delete()) { "pending removal failed" } }

    /** 신선한 서버 신호로 잠김이 확인된 틱에서만. stillLocked는 대상마다 다시 확인한다. */
    @Synchronized fun check(stillLocked: () -> Boolean?) = checkTargets { stillLocked() }

    /** Partial release eligibility is checked per identity, immediately before each signal. */
    @Synchronized fun checkTargets(stillBlocked: (Target) -> Boolean?) {
        if (!pendingFile.isFile) return
        val st = runCatching { load() }.getOrElse { println("[Outerlock] vp/pnpm 대기 기록 손상 · 폐기"); pendingFile.delete(); return }
        if (st.boot != bootId()) { pendingFile.delete(); return }
        if (!st.notified) { warn(st); return }
        val now = elapsed()
        if (now < st.due) return
        val remaining = mutableListOf<Target>(); var signaled = 0; var goneOnly = 0; var failures = 0; var released = 0
        for (t in st.targets) {
            when (stillBlocked(t)) { // true 진행 / false 풀림·세대 변경: 취소 / null 확인 불가: 기록 유지하고 중단
                true -> {}
                false -> { released++; continue }
                null -> { println("[Outerlock] vp/pnpm 종료 보류 · 잠금 재확인 실패"); return }
            }
            val kill = t.termAt >= 0
            if (kill && now - t.termAt < killAfterSeconds) { remaining += t; continue }
            when (signal(t, if (kill) "SIGKILL" else "SIGTERM", 200)) {
                Sig.GONE, Sig.IDENTITY_CHANGED -> goneOnly++
                Sig.SIGNALED_GONE -> signaled++
                Sig.SIGNALED_ALIVE -> remaining += if (kill) t else Target(t.pid, t.start, t.name, now, t.exe, t.script)
                Sig.UNREADABLE, Sig.UNAVAILABLE -> { failures++; remaining += t }
            }
        }
        if (remaining.isEmpty()) check(pendingFile.delete() || !pendingFile.exists()) { "pending removal failed" }
        else persist(State(st.boot, true, st.due, remaining))
        if (released > 0) println("[Outerlock] 선택 해제된 대상 ${released}개 종료대기에서 제외 · 신호 안 보냄")
        if (signaled > 0 || goneOnly > 0) notify("잠금 5분 뒤 vp/pnpm 정리: 종료 ${signaled}개" + (if (goneOnly > 0) ", 이미 종료/교체돼 신호 안 보냄 ${goneOnly}개" else "") + ".")
        if (failures > 0) println("[Outerlock] vp/pnpm ${failures}개 신호 불가(읽기 실패 또는 pidfd 없음) · 종료 안 함, 다음 틱 재시도")
    }

    private fun warn(st: State) {
        val ok = notify("잠금이 걸렸어요. 5분 뒤에도 켜져 있으면 종료돼요: ${st.targets.take(5).joinToString(", ") { it.name }}" + (if (st.targets.size > 5) " 외 ${st.targets.size - 5}개" else "") + " (총 ${st.targets.size}개)")
        if (ok) persist(State(st.boot, true, elapsed() + graceSeconds, st.targets))
        else println("[Outerlock] 경고 알림 전달 실패 · 종료는 전달 성공 후 5분부터")
    }

    private fun persist(st: State) {
        val arr = JSONArray(); st.targets.forEach { arr.put(JSONObject().put("pid", it.pid).put("start", it.start).put("name", it.name).put("termAt", it.termAt).put("exe", it.exe).put("script", it.script)) }
        val json = JSONObject().put("schema", 4).put("boot", st.boot).put("notified", st.notified).put("due", st.due).put("targets", arr).toString()
        val tmp = File(pendingFile.parentFile, pendingFile.name + ".tmp")
        tmp.writeText(json)
        check(tmp.renameTo(pendingFile)) { "pending rename failed" }
        check(pendingFile.readText() == json) { "pending readback mismatch" }
    }

    private fun load(): State {
        val j = JSONObject(pendingFile.readText()); require(j.getInt("schema") == 4)
        val a = j.getJSONArray("targets")
        return State(j.getString("boot"), j.getBoolean("notified"), j.getLong("due"),
            (0 until a.length()).map { a.getJSONObject(it).let { t -> Target(t.getLong("pid"), t.getLong("start"), t.getString("name"), t.getLong("termAt"), t.getString("exe"), t.getString("script")) } })
    }

    internal fun select(procs: List<ProcInfo>): List<Target> = procs
        .filter { it.pid != selfPid && it.uid == selfUid }
        .mapNotNull { p -> targetName(p)?.let { Target(p.pid, p.start, "$it(pid ${p.pid}: ${p.argv.drop(if (p.argv.firstOrNull()?.substringAfterLast('/') == "node") 1 else 0).joinToString(" ").substringAfterLast('/').take(60)})", -1, p.exe.removeSuffix(" (deleted)"), p.script ?: "") } }

    internal fun targetName(p: ProcInfo): String? {
        val a0 = p.argv.firstOrNull()?.substringAfterLast('/') ?: return null
        val exe = p.exe.removeSuffix(" (deleted)")
        val vpBin = Regex("^" + Regex.escape(home) + "/\\.local/share/vite-plus/[^/]+/bin/vp$")
        val vpJs = Regex("^" + Regex.escape(home) + "/.+/node_modules/vite-plus/bin/vp(\\.m?js)?$")
        val pnpmJs = Regex("^(" + Regex.escape(home) + "|/usr)/.*/pnpm/bin/pnpm\\.(c|m)?js$")
        val pnpmBin = Regex("^(/usr/bin|/usr/local/bin|" + Regex.escape(home) + "/\\.local/(bin|share/pnpm))/pnpm$")
        // vite-plus가 내려받은 pnpm 네이티브 바이너리. 실행 파일 경로가 정확히 이 설치 위치일 때만(argv0은 전체 경로로 들어온다).
        val pnpmNative = Regex("^" + Regex.escape(home) + "/\\.local/share/vite-plus/package_manager/pnpm/[^/]+/pnpm/bin/pnpm\\.native$")
        if (pnpmNative.matches(exe)) return "pnpm"
        if (a0 == "vp" && vpBin.matches(exe)) return "vp"
        if (a0 == "pnpm" && pnpmBin.matches(exe)) return "pnpm"
        if (a0 == "node" && !(p.argv.getOrNull(1) ?: "-").startsWith("-")) {
            val s = p.script ?: return null
            if (vpJs.matches(s)) return "vp"
            if (pnpmJs.matches(s)) return "pnpm"
        }
        return null
    }

    companion object {
        private const val HELPER = """
import os,sys,signal,select
pid=int(sys.argv[1]);start=int(sys.argv[2]);sig=getattr(signal,sys.argv[3]);wait=float(sys.argv[4]);exe=sys.argv[5];script=sys.argv[6]
try: fd=os.pidfd_open(pid)
except ProcessLookupError: sys.exit(10)
except Exception: sys.exit(12)
try:
    s=open('/proc/%d/stat'%pid).read(); f=s[s.rindex(')')+2:].split(); st=int(f[19]); z=f[0]=='Z'
except FileNotFoundError: sys.exit(10)
except Exception: sys.exit(14)
if z: sys.exit(10)
if st!=start: sys.exit(11)
try:
    cur=os.readlink('/proc/%d/exe'%pid)
    if cur.endswith(' (deleted)'): cur=cur[:-10]
    if cur!=exe: sys.exit(11)
    if script:
        av=open('/proc/%d/cmdline'%pid,'rb').read().split(b'\0')
        a1=av[1].decode() if len(av)>1 else ''
        if not a1 or a1.startswith('-') or os.path.realpath(os.path.join(os.readlink('/proc/%d/cwd'%pid),a1))!=script: sys.exit(11)
except SystemExit: raise
except FileNotFoundError: sys.exit(10)
except Exception: sys.exit(14)
try: signal.pidfd_send_signal(fd,sig)
except ProcessLookupError: sys.exit(10)
except Exception: sys.exit(12)
p=select.poll();p.register(fd,select.POLLIN)
sys.exit(0 if p.poll(wait) else 13)
"""
        fun uptimeSeconds(): Long = File("/proc/uptime").readText().trim().substringBefore(' ').substringBefore('.').toLong()
        fun readBootId(): String = File("/proc/sys/kernel/random/boot_id").readText().trim()
        fun currentUid(): Long = (java.nio.file.Files.getAttribute(File("/proc/self").toPath(), "unix:uid") as Int).toLong()

        private fun parseStat(pid: Long): Long {
            val stat = File("/proc/$pid/stat").readText()
            return stat.substring(stat.lastIndexOf(')') + 2).split(' ')[19].toLong()
        }

        /** pidfd로 신원을 묶어 신호를 보낸다. 헬퍼 2초 초과는 강제 종료 후 UNAVAILABLE(닫힌 채 실패). */
        fun pidfdSignal(t: Target, sig: String, waitMs: Long): Sig = runCatching {
            val p = ProcessBuilder("python3", "-c", HELPER, t.pid.toString(), t.start.toString(), sig, waitMs.toString(), t.exe, t.script)
                .redirectOutput(ProcessBuilder.Redirect.DISCARD).redirectError(ProcessBuilder.Redirect.DISCARD).start()
            if (!p.waitFor(2, TimeUnit.SECONDS)) { p.destroyForcibly(); return@runCatching Sig.UNAVAILABLE }
            when (p.exitValue()) {
                0 -> Sig.SIGNALED_GONE; 13 -> Sig.SIGNALED_ALIVE; 10 -> Sig.GONE; 11 -> Sig.IDENTITY_CHANGED; 14 -> Sig.UNREADABLE
                else -> Sig.UNAVAILABLE
            }
        }.getOrDefault(Sig.UNAVAILABLE)

        /** 내 소유 프로세스를 못 읽으면 예외: 일부만 보고 성공한 것처럼 기록하지 않는다. */
        fun scanProc(): List<ProcInfo> {
            val me = currentUid()
            return (File("/proc").listFiles() ?: error("/proc unreadable")).mapNotNull { d ->
                val pid = d.name.toLongOrNull() ?: return@mapNotNull null
                try {
                    val uid = (java.nio.file.Files.getAttribute(d.toPath(), "unix:uid") as Int).toLong()
                    if (uid != me) return@mapNotNull null
                    val argv = File(d, "cmdline").readBytes().toString(Charsets.UTF_8).split('\u0000').filter { it.isNotEmpty() }
                    val exe = runCatching { java.nio.file.Files.readSymbolicLink(File(d, "exe").toPath()).toString() }.getOrDefault("")
                    val script = argv.getOrNull(1)?.takeIf { !it.startsWith("-") }?.let { a ->
                        runCatching {
                            val cwd = java.nio.file.Files.readSymbolicLink(File(d, "cwd").toPath())
                            cwd.resolve(a).toRealPath().toString()
                        }.getOrNull()
                    }
                    ProcInfo(pid, parseStat(pid), uid, argv, exe, script)
                } catch (_: NoSuchFileException) { null } catch (_: java.io.FileNotFoundException) {
                    if (d.exists()) throw IllegalStateException("proc read failed pid=$pid") else null
                }
            }
        }

        /** DBus 전달 성공 = notify-send가 5초 안에 exit 0. 시간 초과 명령은 종료한다. */
        fun notifySend(message: String): Boolean {
            println("[Outerlock] $message")
            return runCatching {
                val p = ProcessBuilder("notify-send", "-a", "Outerlock", "Outerlock", message)
                    .redirectOutput(ProcessBuilder.Redirect.DISCARD).redirectError(ProcessBuilder.Redirect.DISCARD).start()
                if (!p.waitFor(5, TimeUnit.SECONDS)) { p.destroyForcibly(); false } else p.exitValue() == 0
            }.getOrDefault(false)
        }
    }
}
