package dev.rycont.outerlock

import java.nio.file.Files
import java.nio.file.Path
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNotEquals
import kotlin.test.assertNull
import kotlin.test.assertTrue

class FlatpakPolicyTest {
    private val off = EntityState(emptyList())
    private val on = EntityState(listOf(
        LockedEntity("block https://fixture.invalid/selected", EntityKind.Network, listOf("pluck")),
        LockedEntity("block program fixture-cli", EntityKind.Network, listOf("pluck")),
        LockedEntity("import 00000000-0000-0000-0000-000000000000", EntityKind.Network, listOf("pluck")),
        LockedEntity("block ignored.fixture.invalid", EntityKind.Network, listOf("other")),
        LockedEntity("pnpm", EntityKind.CLI, emptyList()),
    ))

    @Test fun invalidFirstReadDoesNotCreateAnUnlockedPolicy() = fixture { root ->
        assertNull(FlatpakPolicy(root, { null }).refresh("https://fixture.invalid").locked)
        assertFalse(Files.exists(root.resolve("current")))
    }

    @Test fun onlyCompleteChangesReplaceTheCurrentSnapshot() = fixture { root ->
        var next: EntityState? = on
        var url: String? = null
        val tick = FlatpakPolicy(root, { url = it; next })
        val current = root.resolve("current")
        assertTrue(tick.refresh("https://fixture.invalid/status").locked == true)
        assertEquals("https://fixture.invalid/locked", url)
        val first = Files.readSymbolicLink(current)
        assertEquals("block https://fixture.invalid/selected\nblock program fixture-cli\n", Files.readString(current.resolve("outerlock.net-rules")))
        assertEquals("pnpm\n", Files.readString(current.resolve("outerlock.exec-deny")))
        assertFalse(Files.exists(current.resolve("outerlock-tools")))
        tick.refresh("https://fixture.invalid")
        assertEquals(first, Files.readSymbolicLink(current))
        next = null
        assertNull(tick.refresh("https://fixture.invalid").locked)
        assertEquals(first, Files.readSymbolicLink(current))
        next = EntityState(listOf(LockedEntity("allow fixture.invalid", EntityKind.Network, listOf("pluck"))))
        assertNull(tick.refresh("https://fixture.invalid").locked)
        assertEquals(first, Files.readSymbolicLink(current))
        assertFalse(FlatpakPolicy(root, { off }).refresh("https://fixture.invalid").locked ?: true)
        assertNotEquals(first, Files.readSymbolicLink(current))
        assertTrue(Files.exists(root.resolve(first)))
        assertEquals("", Files.readString(current.resolve("outerlock.net-rules")))
        assertTrue(Files.readString(current.resolve("outerlock.status")).endsWith(" unlocked\n"))
    }

    @Test fun partialReleasePublishesOnlyRemainingNamesAndInvalidNamePreservesIt() = fixture { root ->
        val vp = LockedEntity("vp", EntityKind.CLI, emptyList())
        var next = on.copy(entities = on.entities + vp)
        val tick = FlatpakPolicy(root, { next })
        val current = root.resolve("current")
        val list = current.resolve("outerlock.exec-deny")
        assertEquals(true, tick.refresh("https://fixture.invalid").locked)
        assertEquals("pnpm\nvp\n", Files.readString(list))
        next = on
        assertEquals(true, tick.refresh("https://fixture.invalid").locked)
        assertEquals("pnpm\n", Files.readString(list))
        val retained = Files.readSymbolicLink(current)
        next = on.copy(entities = on.entities + LockedEntity("path/tool", EntityKind.CLI, emptyList()))
        assertNull(tick.refresh("https://fixture.invalid").locked)
        assertEquals(retained, Files.readSymbolicLink(current))
        assertEquals("pnpm\n", Files.readString(list))
        next = on.copy(entities = on.entities.filterNot { it.kind == EntityKind.CLI })
        assertEquals(true, tick.refresh("https://fixture.invalid").locked)
        assertEquals("", Files.readString(list))
    }

    private fun fixture(test: (Path) -> Unit) {
        val work = Files.createTempDirectory("outerlock-flatpak-test-")
        try { test(work.resolve("outerlock-policy")) } finally { work.toFile().deleteRecursively() }
    }
}
