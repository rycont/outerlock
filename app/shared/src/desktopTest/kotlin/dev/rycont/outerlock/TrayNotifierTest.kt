package dev.rycont.outerlock

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class TrayNotifierTest {
    @Test fun firstKnownStateAndRepeatsStayQuiet() {
        val tray = TrayNotifier()
        assertNull(tray.observe(""))
        assertEquals(TrayNotifier.Icon.UNKNOWN, tray.icon)
        assertNull(tray.observe("locked"))
        assertEquals(TrayNotifier.Icon.LOCKED, tray.icon)
        assertNull(tray.observe("locked"))
    }

    @Test fun anUnknownReadDoesNotResetTransitionDetection() {
        val tray = TrayNotifier()
        assertNull(tray.observe("locked"))
        assertNull(tray.observe("unknown"))
        assertEquals(TrayNotifier.LockChanged(false), tray.observe("unlocked"))
        assertNull(tray.observe("unlocked"))
        assertEquals(TrayNotifier.LockChanged(true), tray.observe("locked"))
    }
}
