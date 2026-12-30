package dev.rycont.outerlock

import java.io.File
import java.nio.file.Files
import java.nio.file.LinkOption.NOFOLLOW_LINKS
import java.nio.file.attribute.BasicFileAttributes
import java.util.concurrent.TimeUnit

/**
 * GUI 세션 디스플레이 준비 판정.
 *
 * linger로 부팅과 함께 뜨는 사용자 서비스는 DISPLAY 없는 환경에서 시작되고, 실행 중인
 * 프로세스는 나중에 사용자 매니저 환경에 임포트된 DISPLAY를 받지 못한다. 그래서 준비
 * 여부는 소켓 파일 존재만이 아니라 "매니저 환경이 DISPLAY 계열을 광고하고, 그 디스플레이의
 * 소켓이 실제 소켓 파일로 존재하며 현재 사용자 소유"인지로 판정한다. 소켓 아이덴티티
 * (inode)는 세션 교체(로그아웃/재로그인) 감지에 쓴다. 실패/타임아웃은 전부 "준비 안 됨".
 */
object DisplayReadiness {
    data class Display(val kind: String, val socket: File, val identity: Any?)

    class Fs(val x11Dir: File = File("/tmp/.X11-unix")) {
        fun attrs(f: File): BasicFileAttributes? =
            runCatching { Files.readAttributes(f.toPath(), BasicFileAttributes::class.java, NOFOLLOW_LINKS) }.getOrNull()
        fun owner(f: File): String? = runCatching { Files.getOwner(f.toPath(), NOFOLLOW_LINKS).name }.getOrNull()
        fun waylandSocket(runtimeDir: String, name: String): File = File(runtimeDir, name)
        fun x11Socket(display: Int): File = File(x11Dir, "X$display")
    }

    /** 사용자 매니저 환경 읽기(우리 매니저, 비특권). 실패/타임아웃은 주차 유지. */
    fun managerEnv(): Map<String, String> {
        return try {
            val p = ProcessBuilder("systemctl", "--user", "show-environment").redirectErrorStream(true).start()
            if (!p.waitFor(5, TimeUnit.SECONDS)) { p.destroyForcibly(); return emptyMap() }
            if (p.exitValue() != 0) return emptyMap()
            val m = LinkedHashMap<String, String>()
            for (line in p.inputStream.bufferedReader().readText().split('\n')) {
                val i = line.indexOf('=')
                if (i > 0) m[line.substring(0, i)] = line.substring(i + 1)
            }
            m
        } catch (t: Throwable) {
            emptyMap()
        }
    }

    /** DISPLAY 값(":0", ":0.0", "host:10.0")에서 X 디스플레이 번호 추출. */
    fun xDisplayNumber(value: String): Int? {
        val i = value.lastIndexOf(':'); if (i < 0) return null
        val rest = value.substring(i + 1); val dot = rest.indexOf('.')
        return (if (dot < 0) rest else rest.substring(0, dot)).toIntOrNull()
    }

    /** 매니저 환경이 광고하고 살아있는(우리 소유 소켓) 디스플레이. 없으면 null. */
    fun readyDisplay(env: Map<String, String> = managerEnv(), fs: Fs = Fs()): Display? {
        val user = System.getProperty("user.name")
        fun liveSocket(f: File): Any? {
            val a = fs.attrs(f) ?: return null
            if (!a.isOther || a.isSymbolicLink) return null // unix 소켓만; 일반 파일/심볼릭 링크 거부
            if (fs.owner(f) != user) return null            // 다른 사용자/루트 소유 소켓 거부
            return a.fileKey()
        }
        val wl = env["WAYLAND_DISPLAY"]; val rt = env["XDG_RUNTIME_DIR"]
        if (!wl.isNullOrBlank() && !rt.isNullOrBlank()) {
            val f = fs.waylandSocket(rt, wl)
            liveSocket(f)?.let { return Display("wayland", f, it) }
        }
        val xd = env["DISPLAY"]
        if (!xd.isNullOrBlank()) {
            val n = xDisplayNumber(xd)
            if (n != null) {
                val f = fs.x11Socket(n)
                liveSocket(f)?.let { return Display("x11", f, it) }
            }
        }
        return null
    }
}

/** UI 복구용 자체 재시작 횟수 제한(부팅당). 무한 크래시 루프 방지. */
object UiRestartBudget {
    const val MAX_PER_BOOT = 3
    private fun defaultFile(): File {
        val base = System.getenv("XDG_CACHE_HOME")?.takeIf { it.isNotBlank() }
            ?: File(System.getProperty("user.home"), ".cache").path
        return File(base, "outerlock.ui-restarts")
    }
    private fun bootId(): String =
        runCatching { File("/proc/sys/kernel/random/boot_id").readText().trim() }.getOrDefault("")

    /** 재시작 한 번 소비. 예산 내면 true, 소진이면 false(그대로 주차). */
    fun consume(budgetFile: File = defaultFile(), boot: String = bootId()): Boolean {
        val parts = runCatching { budgetFile.readText().trim().split(Regex("\\s+")) }.getOrDefault(emptyList())
        val count = if (parts.size == 2 && parts[0] == boot) parts[1].toIntOrNull() ?: 0 else 0
        if (count >= MAX_PER_BOOT) return false
        runCatching {
            budgetFile.parentFile?.mkdirs()
            val tmp = File(budgetFile.parentFile, "." + budgetFile.name + ".tmp")
            tmp.writeText("$boot ${count + 1}\n")
            check(tmp.renameTo(budgetFile)) { "budget rename failed" }
        }.onFailure { return false }
        return true
    }
}
