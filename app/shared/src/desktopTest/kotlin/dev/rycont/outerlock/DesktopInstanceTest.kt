package dev.rycont.outerlock

import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import kotlin.test.*

class DesktopInstanceTest {
    private fun privateBus(check: (Process, String) -> Unit) {
        val daemon = ProcessBuilder("dbus-daemon", "--session", "--nofork", "--nopidfile", "--print-address=1")
            .redirectError(ProcessBuilder.Redirect.INHERIT).start()
        try {
            val address = assertNotNull(daemon.inputReader().readLine())
            check(daemon, address)
        } finally {
            daemon.destroy()
            if (!daemon.waitFor(2, TimeUnit.SECONDS)) daemon.destroyForcibly()
        }
    }

    @Test fun oneOwnerQueuesEarlyShowAndReleasesItsNameOnClose() = privateBus { _, address ->
        val called = AtomicInteger()
        val lost = AtomicInteger()
        assertFalse(DesktopInstance.showExisting(address))
        assertNotNull(DesktopInstance.claim(address, lost::incrementAndGet)).use { first ->
            assertNull(DesktopInstance.claim(address, lost::incrementAndGet))
            assertTrue(DesktopInstance.showExisting(address))
            first.listen { called.incrementAndGet() }
            assertEquals(1, called.get())
            assertTrue(DesktopInstance.showExisting(address))
            assertEquals(2, called.get())
        }
        assertEquals(0, lost.get())
        assertFalse(DesktopInstance.showExisting(address))
        assertNotNull(DesktopInstance.claim(address, lost::incrementAndGet)).close()
    }

    @Test fun lostBusNotifiesTheEnforcementOwner() = privateBus { process, address ->
        val lost = CountDownLatch(1)
        assertNotNull(DesktopInstance.claim(address, lost::countDown)).use {
            process.destroy()
            assertTrue(lost.await(4, TimeUnit.SECONDS), "ownership loss must stop enforcement")
        }
    }

    @Test fun resolvesAnExistingSessionBusAndNeverFallsBackToAnIndependentOwner() {
        assertEquals("unix:abstract=/tmp/test", DesktopInstance.sessionAddress(mapOf(
            "DBUS_SESSION_BUS_ADDRESS" to "unix:abstract=/tmp/test", "XDG_RUNTIME_DIR" to "/run/user/1000",
        )))
        assertEquals("unix:path=/run/user/1000/bus", DesktopInstance.sessionAddress(mapOf("XDG_RUNTIME_DIR" to "/run/user/1000")))
        assertEquals("unix:path=/tmp/a%2cb/bus", DesktopInstance.sessionAddress(mapOf("XDG_RUNTIME_DIR" to "/tmp/a,b")))
        assertNull(DesktopInstance.sessionAddress(emptyMap()))
        assertFailsWith<IllegalArgumentException> { DesktopInstance.claim(null) {} }
    }
}
