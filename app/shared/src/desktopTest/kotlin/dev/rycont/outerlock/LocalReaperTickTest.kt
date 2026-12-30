package dev.rycont.outerlock

import java.io.File
import java.nio.file.Files
import java.time.Instant
import java.time.ZoneId

/** In-memory process/signal boundaries only. Never starts or signals a process. */
fun main() {
    val safe = tests.filter { it.first !in setOf("realPidfdRoute", "endToEndOwnedHarmlessVpUnderTempHome") }
    safe.forEach { (name, test) -> test(); println("PASS $name") }
    for (mode in listOf("same", "unlocked", "revision", "unavailable", "override", "noon", "noonLocked")) {
        val root = Files.createTempDirectory("local-reaper-tick").toFile()
        try {
            val paths = DesktopPaths(root, File(root,"config").also{it.mkdirs()}, File(root,"cache").also{it.mkdirs()})
            paths.policy.writeText("block example.invalid\n")
            val e=Env(); e.procs=listOf(vp)
            val reaper=e.r(); reaper.onNewLock(); val original=e.f.readText()
            paths.engaged.writeText("${Instant.parse("2026-11-24T14:00:00Z").epochSecond}\n")
            paths.remote.writeText("{\"locked\":true,\"revision\":7}")
            var snap: LockSnapshot? = when(mode) {
                "unlocked" -> LockSnapshot(false,7)
                "revision" -> LockSnapshot(true,8)
                "unavailable", "noon" -> null
                else -> LockSnapshot(true,7)
            }
            val urls=mutableListOf<String>()
            val now=if(mode=="noon"||mode=="noonLocked") Instant.parse("2026-11-25T03:00:00Z") else Instant.parse("2026-11-24T14:05:00Z")
            val enforcer=DesktopEnforcer(paths,{now},ZoneId.of("Asia/Seoul"),{url->urls+=url;snap},networkEnforcerAvailable={true},guards={},reaper=reaper)
            if(mode=="override") paths.override.writeText("1")
            if(mode=="noonLocked") paths.noonLatch.writeText("{\"schema\":1,\"revision\":7}")
            e.up+=299;enforcer.tick("https://local.invalid/status",network=false)
            ok(e.sent.isEmpty(),"$mode no signal before five minutes")
            if(mode !in setOf("override","noon")) ok(e.f.readText()==original,"$mode due/grace unchanged before deadline")
            e.up+=1;enforcer.tick("https://local.invalid/status",network=false)
            when(mode) {
                "same", "noonLocked" -> {ok(e.sent==listOf(10L to "SIGTERM"),"local due tick runs at 300s");ok(!e.f.exists(),"cleared after fake confirmed gone")}
                "unavailable" -> {ok(e.sent.isEmpty()&&e.f.exists(),"unavailable keeps pending, no signal");ok(e.f.readText()==original,"unavailable keeps due/identity")}
                else -> ok(e.sent.isEmpty()&&!e.f.exists(),"$mode cancels without signal")
            }
            if(mode !in setOf("override","noon","noonLocked")) ok(urls.single().startsWith("https://local.invalid/lock?n="),"$mode fresh cache-busted check despite network=false")
            if(mode=="noonLocked") ok(!paths.noonLatch.exists(),"noonLocked: server locked keeps valve shut and clears stale latch")
            if(mode=="noon") ok(paths.noonLatch.exists(),"noon: unreachable server opens valve (fail-open)")
            println("PASS localTick_$mode")
        } finally {root.deleteRecursively()}
    }
    println("PASS ${safe.size+7} process-free reaper cases")
}
