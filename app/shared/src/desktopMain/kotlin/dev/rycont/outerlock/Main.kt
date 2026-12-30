package dev.rycont.outerlock

import androidx.compose.runtime.*
import androidx.compose.ui.graphics.painter.BitmapPainter
import androidx.compose.ui.graphics.painter.Painter
import androidx.compose.ui.graphics.toComposeImageBitmap
import androidx.compose.ui.window.Window
import androidx.compose.ui.window.Tray
import androidx.compose.ui.window.TrayState
import androidx.compose.ui.window.Notification
import androidx.compose.ui.window.application
import androidx.compose.ui.window.rememberWindowState
import androidx.compose.ui.unit.DpSize
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** The same shared screen as Android, with one background enforcement owner. */
fun main(args: Array<String>) {
    val flatpak = FlatpakDesktop.active
    val hasDisplay = !System.getenv("DISPLAY").isNullOrBlank() || !System.getenv("WAYLAND_DISPLAY").isNullOrBlank()
    if (flatpak && !hasDisplay) error("Outerlock Flatpak needs a desktop login session")
    if (!flatpak && "--show" in args) {
        check(DesktopInstance.showExisting()) { "Outerlock is not ready; start outerlock.service first" }
        return
    }
    val replacement = if (flatpak) FlatpakUpdateRestart.prepareReplacement(args) else null
    if (replacement == false) return
    fun claimInstance() = DesktopInstance.claim(onOwnershipLost = {
        // A replacement session bus could grant a new owner. Stop this enforcement loop first.
        System.err.println("[Outerlock] D-Bus ownership lost; stopping enforcement")
        Runtime.getRuntime().halt(1)
    })
    val instance = if (replacement == true) {
        // The old owner releases its D-Bus name by exiting; never run two policy publishers.
        val deadline = System.nanoTime() + java.util.concurrent.TimeUnit.SECONDS.toNanos(30)
        var next = claimInstance()
        while (next == null && System.nanoTime() < deadline) {
            Thread.sleep(200)
            next = claimInstance()
        }
        checkNotNull(next) { "Outerlock update could not take ownership" }
    } else claimInstance()
    if (instance == null) {
        if (flatpak && "--background" in args) return
        // A concurrent launch must never start another enforcement loop.
        repeat(20) { if (DesktopInstance.showExisting()) return; Thread.sleep(100) }
        error("Outerlock is already running but window activation is unavailable")
    }
    Runtime.getRuntime().addShutdownHook(Thread({
        runCatching { instance.close() }
        // SIGTERM 수신 시 D-Bus 연결을 닫고 바로 내린다. 참고: 저널의 pure-virtual abort는
        // 종료가 아니라 시작 시 런처(libapplauncher) 헬퍼 프로세스의 정적 소멸 아티팩트로
        // 본 데몬과 무관하다(2026-11-21 확인). 상태는 틱마다 이미 기록된다.
        Runtime.getRuntime().halt(0)
    }, "outerlock-clean-exit"))
    if (flatpak) println("[Outerlock] Flatpak publishes local policy files only") else println("[Outerlock] startup headless=${System.getenv("OUTERLOCK_HEADLESS") == "1"} enabled=${System.getenv("OUTERLOCK_ENFORCE") != "0"}")
    val statusUrl = System.getenv("OUTERLOCK_STATUS_URL") ?: "https://outerlock.rycont.workers.dev/status"
    val state = OuterlockState().apply { urlText = statusUrl; showSetup = false }
    if (flatpak) state.enforceStatus = "잠금 상태 확인 중…"
    fun showTick(locked: Boolean?, note: String?) {
        locked?.let { state.serverState = if (it) "locked" else "unlocked" }
        state.enforceStatus = note
    }
    val flatpakPolicy = if (flatpak) FlatpakPolicy(FlatpakPolicy.dataDirectory(), onResult = { showTick(it.locked, it.note) }) else null
    val scope = CoroutineScope(Dispatchers.IO)
    // The desktop only reads the lock state and applies it. Unlocking is a phone or web action.
    val actions = object : OuterlockActions {
        override fun checkNow() {
            scope.launch {
                state.checking = true
                // 수동 동기화는 잠금 상태 자체를 다시 읽는다.
                // Refresh the lock state itself, not just the ledger.
                if (flatpakPolicy != null) {
                    flatpakPolicy.refresh(statusUrl)
                } else if (System.getenv("OUTERLOCK_ENFORCE") != "0") {
                    runCatching { NativeDesktopPolicy.tick(state.urlText, network = true) }.onSuccess { res ->
                        res.locked?.let { state.serverState = if (it) "locked" else "unlocked" }
                        state.enforceStatus = res.note
                    }
                } else {
                    NativeDesktopPolicy.fetchLocked(state.urlText)?.let { state.serverState = if (it) "locked" else "unlocked" }
                }
                state.checking = false
            }
        }
        override fun toggleSetup() { state.showSetup = !state.showSetup }
        override fun saveUrl() { checkNow() }
    }
    // Remote reads happen on a state hint/reconnect, not on a healthy-link timer.
    DesktopLink.start(statusUrl, flatpakTick = flatpakPolicy?.let { policy -> { policy.refresh(statusUrl).locked != null } },
        onTick = { showTick(it.locked, it.note) })
    // Local guard/noon maintenance. Remote reconciliation only while link is stale/disconnected.
    scope.launch {
        var iteration = 0
        while (isActive) {
            iteration++
            if (flatpakPolicy != null) {
                flatpakPolicy.refresh(statusUrl)
            } else if (System.getenv("OUTERLOCK_ENFORCE") != "0") {
                // The relay is only a doorbell. Keep the existing periodic recovery read.
                val network = !DesktopLink.healthy() || iteration % 2 == 1
                runCatching { NativeDesktopPolicy.tick(state.urlText, network = network) }.onSuccess { res ->
                    res.locked?.let { state.serverState = if (it) "locked" else "unlocked" }
                    state.enforceStatus = res.note
                    if (!DesktopLink.healthy()) DesktopLink.recordReconciliation(res.locked != null)
                    println("[Outerlock] ${if (network) "fallback(remote)" else "maintenance(local)"}: ${res.note}")
                }.onFailure {
                    state.enforceStatus = "PC 차단 확인 중 오류"
                    println("[Outerlock] periodic enforcement failed: ${it.javaClass.simpleName}")
                }
            } else {
                NativeDesktopPolicy.fetchLocked(state.urlText)?.let { state.serverState = if (it) "locked" else "unlocked" }
            }
            delay(30_000)
        }
    }
    if (!flatpak && System.getenv("OUTERLOCK_HEADLESS") == "1") {
        // 창 없는 백그라운드 모드: 링크와 주기 루프만 돌린다(GUI 세션 없는 머신용).
        // 명시적 headless는 세션 소켓이 나타나도 절대 스스로 재시작하지 않는다.
        java.util.concurrent.CountDownLatch(1).await()
        return
    }
    if (!hasDisplay) {
        // linger 부팅 경로: 이 JVM에는 DISPLAY가 없고, 실행 중 프로세스는 나중에 사용자
        // 매니저 환경에 임포트되는 DISPLAY를 받지 못한다. 집행/링크 루프는 이미 위에서
        // 돌고 있으므로, 매니저 환경에 세션 디스플레이가 임포트될 때까지 기다렸다가 한 번
        // 깨끗하게 종료해 systemd Restart=always가 새 환경으로 UI를 띄우게 한다. 이 전환
        // 동안 몇 초간 집행 프로세스가 내려가지만 게시된 네트워크 규칙 파일은 그대로 유지된다.
        println("[Outerlock] degraded-ui: 디스플레이 없이 시작 · 차단 집행 계속, 세션 대기 중")
        while (true) {
            Thread.sleep(15_000)
            if (DisplayReadiness.readyDisplay() != null) {
                println("[Outerlock] degraded-ui: 세션 디스플레이 준비됨 · UI 전환 재시작")
                kotlin.system.exitProcess(0)
            }
        }
    }
    val visibleState = mutableStateOf("--background" !in args)
    if (flatpak) scope.launch {
        FlatpakUpdateRestart.watch(background = { !visibleState.value }) {
            // Leave the durable current policy snapshot alone. Host and browser readers remain
            // independent while the prepared replacement takes over the session name.
            Runtime.getRuntime().halt(0)
        }
    }
    val activationState = mutableStateOf(0)
    val failedIdentity: Any? = try {
        application {
            var visible by visibleState
            var activation by activationState
            if (flatpak) LaunchedEffect(Unit) {
                // Only the single app owner requests it, once it has a visible window.
                // Portal-launched background instances do not show a dialog at login.
                snapshotFlow { visibleState.value }.first { it }
                withContext(Dispatchers.IO) { FlatpakDesktop.enableLoginAutostart() }
            }
            DisposableEffect(instance) {
                instance.listen {
                    java.awt.EventQueue.invokeLater {
                        if (!visible) {
                            scope.launch { flatpakPolicy?.refresh(statusUrl) }
                        }
                        visible = true; activation++
                    }
                }
                onDispose { /* Closing the window does not stop the app process. */ }
            }
            // Watch one lock state from live updates, polling and manual refresh.
            val trayState = remember { TrayState() }
            val notifier = remember { TrayNotifier() }
            var trayIcon by remember { mutableStateOf(TrayNotifier.Icon.UNKNOWN) }
            var sni by remember { mutableStateOf<SniTray.Handle?>(null) }
            // Wayland 세션에는 XEmbed 트레이 호스트가 없어 AWT Tray가 조용히 무동작한다
            // (실측: _NET_SYSTEM_TRAY_S0 소유자 없음). Wayland에서는 SNI(dbus) 경로를 쓴다.
            val wayland = remember { System.getenv("XDG_SESSION_TYPE").equals("wayland", ignoreCase = true) }
            if (wayland) {
                LaunchedEffect(Unit) {
                    sni = SniTray.start(onActivate = {
                        visibleState.value = true
                        activationState.value++
                    })
                }
            } else {
                Tray(
                    icon = trayIconPainter(trayIcon),
                    state = trayState,
                    tooltip = "Outerlock",
                    onAction = { visible = true },
                    menu = {
                        Item("열기", onClick = { visible = true })
                        Item("지금 확인", onClick = { actions.checkNow() })
                    },
                )
            }
            LaunchedEffect(Unit) {
                snapshotFlow { state.serverState }.collect { server ->
                    val event = notifier.observe(server)
                    trayIcon = notifier.icon
                    if (wayland) {
                        sni?.update(
                            notifier.icon,
                            "Outerlock - " + when (notifier.icon) {
                                TrayNotifier.Icon.LOCKED -> "잠김"
                                TrayNotifier.Icon.UNLOCKED -> "열림"
                                TrayNotifier.Icon.UNKNOWN -> "상태 확인 중"
                            },
                        )
                    }
                    if (event != null) {
                        val message = if (event.locked) "잠금으로 전환됐어요" else "해제로 전환됐어요"
                        // The Flatpak's notify-send uses the desktop portal. No browser or display receipt.
                        val sent = withContext(Dispatchers.IO) { LockTransitionReaper.notifySend(message) }
                        if (!sent) runCatching {
                            trayState.sendNotification(Notification("Outerlock", message, Notification.Type.Info))
                        }
                    }
                }
            }
            Window(
                visible = visible,
                onCloseRequest = { visible = false },
                title = "Outerlock",
                state = rememberWindowState(size = DpSize(480.dp, 560.dp)),
            ) {
                LaunchedEffect(visible, activation) {
                    if (visible) {
                        window.extendedState = window.extendedState and java.awt.Frame.ICONIFIED.inv()
                        window.toFront()
                        window.requestFocus()
                    }
                }
                OuterlockTheme {
                    if (flatpak) {
                        FlatpakCliReadbackPanel {
                            FlatpakZenInstallPanel { settingsControls ->
                                MainScreen(state, actions, settingsControls = settingsControls)
                            }
                        }
                    } else {
                        MainScreen(state, actions)
                    }
                }
            }
        }
        null
    } catch (t: Throwable) {
        // AWT/Compose 초기화 실패(디스플레이 사라짐 등): 프로세스를 죽이지 않고 창 없이
        // 집행만 계속한다. 실패 당시 디스플레이 아이덴티티를 기억해 같은 소켓으로는 재시도하지 않는다.
        println("[Outerlock] UI 실패(${t.javaClass.simpleName}) · 창 없이 차단 집행만 계속")
        DisplayReadiness.readyDisplay()?.identity
    }
    if (flatpak) return // no systemd manager or restart loop for the package
    // UI가 죽거나 닫힌 뒤: 집행은 계속 유지하면서 디스플레이 소켓이 새 세션으로 교체
    // (아이덴티티 변경)되면 UI 복구를 위해 재시작한다. 무한 크래시 루프 방지로 부팅당 3회 제한.
    while (true) {
        Thread.sleep(30_000)
        val d = DisplayReadiness.readyDisplay() ?: continue
        if (failedIdentity != null && d.identity == failedIdentity) continue
        if (!UiRestartBudget.consume()) {
            println("[Outerlock] UI 재시작 ${UiRestartBudget.MAX_PER_BOOT}회 초과 · 다음 부팅까지 창 없이 집행 계속")
            java.util.concurrent.CountDownLatch(1).await()
        }
        println("[Outerlock] 새 세션 디스플레이 감지 · UI 복구 재시작")
        kotlin.system.exitProcess(0)
    }
}

@Composable
private fun trayIconPainter(icon: TrayNotifier.Icon): Painter = remember(icon) {
    BitmapPainter(drawTrayIconImage(icon).toComposeImageBitmap())
}
