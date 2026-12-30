package dev.rycont.outerlock

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class FlatpakUpdateRestartTest {
    @Test fun readsOnlyTheFlatpakInstanceDeploymentCommit() {
        val commit = "deadbeef".repeat(8)
        assertEquals(commit, FlatpakUpdateRestart.readCommit("[Application]\nname=dev.rycont.Outerlock\n[Instance]\napp-commit=$commit\n"))
        assertNull(FlatpakUpdateRestart.readCommit("[Application]\napp-commit=$commit\n[Instance]\napp-commit=bad\n"))
        assertNull(FlatpakUpdateRestart.readCommit("[Instance]\nruntime-commit=$commit\n"))
    }
}
