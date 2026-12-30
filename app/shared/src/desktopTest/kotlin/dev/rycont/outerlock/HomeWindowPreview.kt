package dev.rycont.outerlock

import androidx.compose.ui.unit.DpSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Window
import androidx.compose.ui.window.application
import androidx.compose.ui.window.rememberWindowState

/** Render only the real shared screen using non-account fixture values. */
fun main(args: Array<String>) = application {
    val width = args.getOrNull(0)?.toIntOrNull() ?: 460
    val height = args.getOrNull(1)?.toIntOrNull() ?: 560
    val signedOut = args.getOrNull(2) == "signed-out"
    val settings = args.getOrNull(2) == "settings"
    val state = OuterlockState().apply {
        showSetup = settings
        serverState = "locked"
        bank = if (signedOut) null else BankSummary(balance = 4209, entries = emptyList())
        unlockTerms = if (signedOut) null else UnlockTerms(social = true, rate = 1)
    }
    val actions = object : OuterlockActions {
        override val ownerFeatures = true
        override fun checkNow() = Unit
        override fun toggleSetup() { state.showSetup = !state.showSetup }
        override fun saveUrl() = Unit
    }
    Window(title = "Outerlock Home Preview", state = rememberWindowState(size = DpSize(width.dp, height.dp)), onCloseRequest = ::exitApplication) {
        OuterlockTheme {
            if (settings) FlatpakZenInstallPanel { settingsControls ->
                MainScreen(state, actions, settingsControls = settingsControls)
            } else MainScreen(state, actions)
        }
    }
}
