package dev.rycont.outerlock

import java.awt.datatransfer.Clipboard
import java.awt.datatransfer.ClipboardOwner
import java.awt.datatransfer.DataFlavor
import java.awt.datatransfer.Transferable
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.attribute.PosixFilePermissions
import kotlin.test.*

class FlatpakCliReadbackTest {
    @Test fun onlyTheExpectedDocumentShapeCanReachReadback() {
        val mount = Path.of("/run/user/1000/doc")
        assertEquals("a111", PreloadDocument.locate("file:///run/user/1000/doc/a111/ld.so.preload", mount)?.id)
        assertEquals("a111", PreloadDocument.locate("file:///run/flatpak/doc/a111/ld.so.preload", mount)?.id)
        assertNull(PreloadDocument.locate("file:///tmp/a111/ld.so.preload", mount))
        assertNull(PreloadDocument.locate("file:///run/user/1000/doc/a111/../ld.so.preload", mount))
        assertNull(PreloadDocument.locate("file://fake/run/user/1000/doc/a111/ld.so.preload", mount))
        assertNull(PreloadDocument.locate("file:///run/user/1000/doc/a111/ld.so.preload#fragment", mount))
    }

    @Test fun realFormModernPortalIdCanReadASelectedEmptyConfigWhileOtherGrantsAreIgnored() = fixture { mount, _ ->
        val id = "pKT5NwmNCBnGfCgt8d3b3_Q"
        val file = Files.createFile(Files.createDirectory(mount.resolve(id)).resolve("ld.so.preload"))
        Files.setPosixFilePermissions(file, PosixFilePermissions.fromString("r--r--r--"))
        val selected = assertNotNull(PreloadDocument.locate(file.toUri().toString(), mount))
        assertEquals(id, selected.id)
        assertEquals(CliReadback.ENTRY_ABSENT, PreloadDocument.inspect(selected, { lookupId ->
            assertEquals(id, lookupId)
            PreloadDocument.hostPath
        }, { true }))
        assertNull(PreloadDocument.locate("file://$mount/a%2Fb/ld.so.preload", mount))
        assertNull(PreloadDocument.locate("file://$mount/%2E%2E/ld.so.preload", mount))
        assertNull(PreloadDocument.locate("file://$mount/${"x".repeat(65)}/ld.so.preload", mount))
    }

    @Test fun parserMatchesExactStableEntryNotNamesAliasesOrComments() {
        fun parse(s: String) = PreloadDocument.contents(s.toByteArray())
        val entry = FlatpakCliLayout.expectedEntry
        assertEquals(CliReadback.ENTRY_PRESENT, parse("/fixture/libraryA.so:$entry\tother.so # comments"))
        assertEquals(CliReadback.OTHER_HOOK_ENTRY, parse("/fixture/bin/outerlockexec.so"))
        assertEquals(CliReadback.OTHER_HOOK_ENTRY, parse(entry.replace("/x86_64/master/active/", "/current/active/")))
        assertEquals(CliReadback.OTHER_HOOK_ENTRY, parse(entry.replace("/active/", "/${"f".repeat(64)}/")))
        assertEquals(CliReadback.ENTRY_ABSENT, parse("# $entry\n$entry.ignore\n"))
        assertEquals(CliReadback.ENTRY_ABSENT, parse("$entry\r\n"))
        assertEquals(CliReadback.ENTRY_ABSENT, parse("liba.so\n# outerlockexec.so\nouterlockexec.so.test\n"))
        assertEquals(CliReadback.ENTRY_ABSENT, parse(""))
        assertEquals(CliReadback.UNVERIFIED, parse("outerlockexec.so\u0000"))
        assertEquals(CliReadback.ENTRY_ABSENT, PreloadDocument.contents(byteArrayOf(0xC0.toByte())))
        assertEquals(CliReadback.OTHER_HOOK_ENTRY, PreloadDocument.contents(byteArrayOf(0xC0.toByte()) + "/outerlockexec.so".toByteArray()))
        for (sep in listOf(":", " ", "\t", "\n")) {
            assertEquals(CliReadback.ENTRY_PRESENT, parse("libx.so$sep$entry"))
        }
        for (nonSep in listOf("\r", "\u000b", "\u000c")) {
            assertEquals(CliReadback.OTHER_HOOK_ENTRY, parse("libx.so$nonSep$entry"))
        }
        assertEquals(CliReadback.ENTRY_PRESENT, parse("$entry#comment at eof"))
        assertEquals(CliReadback.ENTRY_ABSENT, parse("# remove these too: $entry\n# no final newline $entry"))
    }

    @Test fun onlyTheUnmodifiedDefaultSystemLayoutIsAHint() {
        val commit = "a".repeat(64)
        val appPath = "/var/lib/flatpak/app/dev.rycont.Outerlock/x86_64/master/$commit/files"
        val info = "[Application]\nname=dev.rycont.Outerlock\n[Instance]\n" +
            "app-path=$appPath\napp-commit=$commit\narch=x86_64\nbranch=master\n"
        assertTrue(FlatpakCliLayout.hasDefaultSystemLayout(info))
        assertFalse(FlatpakCliLayout.hasDefaultSystemLayout(info.replace("/var/lib/flatpak", "/home/u/.local/share/flatpak")))
        assertFalse(FlatpakCliLayout.hasDefaultSystemLayout(info.replace("arch=x86_64", "arch=aarch64")))
        assertFalse(FlatpakCliLayout.hasDefaultSystemLayout(info.replace("branch=master", "branch=other")))
        assertFalse(FlatpakCliLayout.hasDefaultSystemLayout(info.replace("app-commit=$commit", "app-commit=${"b".repeat(64)}")))
        assertFalse(FlatpakCliLayout.hasDefaultSystemLayout(info + "original-app-path=$appPath\n"))
        assertFalse(FlatpakCliLayout.hasDefaultSystemLayout(info + "app-path=$appPath\n"))
    }

    @Test fun mapsTheKernelOverflowOwnerOnlyWhenRootAndOverflowAreUnmapped() {
        val view = assertNotNull(FlatpakUidView.parse("      1000          0          1\n", 65534, 1000))
        assertTrue(view.permitsOnReadOnlyAppMount(65534, true))
        assertFalse(view.permitsOnReadOnlyAppMount(65534, false))
        assertFalse(view.permitsOnReadOnlyAppMount(1000, true))
        assertFalse(view.permitsOnReadOnlyAppMount(0, true))
        assertFalse(view.permitsOnReadOnlyAppMount(65533, true))
        val unnamespaced = assertNotNull(FlatpakUidView.parse("0 0 4294967295\n", 65534, 1000))
        assertTrue(unnamespaced.permitsOnReadOnlyAppMount(0, true))
        assertFalse(unnamespaced.permitsOnReadOnlyAppMount(65534, true))
        val rootProcess = assertNotNull(FlatpakUidView.parse("0 0 1\n", 65534, 0))
        assertFalse(rootProcess.permitsOnReadOnlyAppMount(0, true))
        assertNull(FlatpakUidView.parse("1000 0 0\n", 65534, 1000))
        assertNull(FlatpakUidView.parse("broken", 65534, 1000))
    }

    @Test fun offersGuidanceForTheRealSystemLayoutWithAnUnmappedReadOnlyPackageOwnerOnly() {
        val temp = Files.createTempDirectory("outerlock-default-system-mount-")
        try {
            val mount = Files.createDirectory(temp.resolve("app"))
            val pkg = Files.createDirectories(mount.resolve("share/outerlock/host-hook"))
            val library = Files.write(pkg.resolve("outerlockexec.so"), ByteArray(128))
            val hash = java.security.MessageDigest.getInstance("SHA-256").digest(Files.readAllBytes(library))
                .joinToString("") { "%02x".format(it.toInt() and 0xff) }
            val metadata = pkg.resolve("host-hook.json")
            Files.writeString(metadata, """{"app_id":"dev.rycont.Outerlock","artifact":"outerlockexec.so","elf_class":"ELF64","flatpak_arch":"x86_64","flatpak_branch":"master","host_libc":"glibc","sha256":"$hash"}""")
            listOf(mount, mount.resolve("share"), mount.resolve("share/outerlock"), pkg).forEach {
                Files.setPosixFilePermissions(it, PosixFilePermissions.fromString("rwxr-xr-x"))
            }
            listOf(library, metadata).forEach {
                Files.setPosixFilePermissions(it, PosixFilePermissions.fromString("rw-r--r--"))
            }
            val commit = "f22eb29cbcc3384f480c2ac7ca167213d7ee7101c37f24f2512fa6401f308c06"
            val info = """
                [Application]
                name=dev.rycont.Outerlock
                runtime=runtime/org.freedesktop.Platform/x86_64/25.08
                [Instance]
                app-path=/var/lib/flatpak/app/dev.rycont.Outerlock/x86_64/master/$commit/files
                app-commit=$commit
                branch=master
                arch=x86_64
                flatpak-version=1.18.6
                extra-args=--usb-list=;--usb-list=;
            """.trimIndent()
            val flatpakInfo = Files.writeString(temp.resolve(".flatpak-info"), info)
            val view = { FlatpakUidView.parse("1000 0 1", 65534, 1000) }
            fun eligible(owner: Long = 65534, readOnly: Boolean = true) =
                FlatpakCliLayout.canOfferConditionalGuidance(flatpakInfo, mount, view) { owner to readOnly }
            assertTrue(eligible())
            assertFalse(eligible(owner = 1000))
            assertFalse(eligible(readOnly = false))
            Files.writeString(flatpakInfo, info.replace("/var/lib/flatpak", "/home/u/.local/share/flatpak"))
            assertFalse(eligible())
            Files.writeString(flatpakInfo, info)
            Files.setPosixFilePermissions(pkg, PosixFilePermissions.fromString("rwxrwxr-x"))
            assertFalse(eligible())
            Files.setPosixFilePermissions(pkg, PosixFilePermissions.fromString("rwxr-xr-x"))
            Files.write(library, ByteArray(128) { 1 })
            assertFalse(eligible())
        } finally {
            temp.toFile().deleteRecursively()
        }
    }

    @Test fun registrationLineRequiresSystemGuidanceAndFreshAbsence() {
        for (state in CliReadback.entries) {
            assertNull(FlatpakCliLayout.registrationLine(false, false, state))
            assertNull(FlatpakCliLayout.registrationLine(true, true, state))
            if (state != CliReadback.ENTRY_ABSENT) {
                assertNull(FlatpakCliLayout.registrationLine(true, false, state))
            }
        }
        assertEquals(FlatpakCliLayout.expectedEntry,
            FlatpakCliLayout.registrationLine(true, false, CliReadback.ENTRY_ABSENT))
    }

    @Test fun copyRegistrationLineWritesTheExactLineWithoutATrailingNewline() {
        val clipboard = Clipboard("registration fixture")
        val line = assertNotNull(FlatpakCliLayout.registrationLine(true, false, CliReadback.ENTRY_ABSENT))
        assertTrue(copyRegistrationLine(line) { clipboard })
        val copied = clipboard.getData(DataFlavor.stringFlavor) as String
        assertContentEquals(line.toByteArray(Charsets.UTF_8), copied.toByteArray(Charsets.UTF_8))
        assertFalse(copied.contains('\n'))
        assertFalse(copied.contains('\r'))
    }

    @Test fun copyRegistrationLineReportsClipboardFailure() {
        val busy = object : Clipboard("busy fixture") {
            override fun setContents(contents: Transferable, owner: ClipboardOwner?) {
                throw IllegalStateException("clipboard unavailable")
            }
        }
        assertFalse(copyRegistrationLine(FlatpakCliLayout.expectedEntry) { busy })
    }

    @Test fun anotherOuterlockHookNeverOffersASecondEntry() {
        val other = PreloadDocument.contents("/other/root/location/outerlockexec.so\n".toByteArray())
        assertEquals(CliReadback.OTHER_HOOK_ENTRY, other)
        assertNull(FlatpakCliLayout.registrationLine(true, false, other))
    }

    @Test fun registrationCardIsHiddenOnlyForVerifiedPresence() {
        for (state in CliReadback.entries) {
            assertEquals(state != CliReadback.ENTRY_PRESENT, showCliRegistrationCard(state), state.name)
        }
        assertFalse(showCliRegistrationCard(CliReadback.ENTRY_PRESENT.afterSnapshotExpiry()))
    }

    @Test fun confirmedEntryDoesNotExpireAndNeverOffersAddition() {
        val present = PreloadDocument.contents(FlatpakCliLayout.expectedEntry.toByteArray())
        assertEquals(CliReadback.ENTRY_PRESENT, present)
        assertNull(FlatpakCliLayout.registrationLine(true, false, present))
        val expired = present.afterSnapshotExpiry()
        assertEquals(CliReadback.ENTRY_PRESENT, expired)
        assertNull(FlatpakCliLayout.registrationLine(true, false, expired))
        assertNull(FlatpakCliLayout.registrationLine(true, false, CliReadback.PREVIOUS_ENTRY_PRESENT))
        assertNull(FlatpakCliLayout.registrationLine(true, false, CliReadback.ENTRY_ABSENT.afterSnapshotExpiry()))
    }

    @Test fun lastCheckSurvivesNewInstancesAndRejectsUnsafeIds() {
        val temp = Files.createTempDirectory("outerlock-cli-last-check")
        try {
            val file = temp.resolve("cli-last-check")
            assertNull(FlatpakCliLastCheck(file).read())
            FlatpakCliLastCheck(file).record("Portal_DOC-321")
            assertEquals("Portal_DOC-321", FlatpakCliLastCheck(file).read())
            assertEquals("rw-------", java.nio.file.attribute.PosixFilePermissions.toString(Files.getPosixFilePermissions(file)))
            Files.writeString(file, "../wrong")
            assertNull(FlatpakCliLastCheck(file).read())
            FlatpakCliLastCheck(file).forget()
            assertNull(FlatpakCliLastCheck(file).read())
        } finally {
            temp.toFile().deleteRecursively()
        }
    }

    @Test fun creationCommandIsOnlyOfferedForReportedMissingOnAnEligibleSystemInstall() {
        val expected = "sudo sh -c 'set -C; umask 022; : > /etc/ld.so.preload'"
        for (state in CliReadback.entries) {
            assertEquals(expected.takeIf { state == CliReadback.REPORTED_NO_CONFIG },
                missingConfigCreationCommand(true, false, state))
            assertNull(missingConfigCreationCommand(false, false, state))
            assertNull(missingConfigCreationCommand(true, true, state))
        }
        assertNull(FlatpakCliLayout.registrationLine(true, false, CliReadback.REPORTED_NO_CONFIG))
    }

    @Test fun unreadableOrReportedMissingIsNotVerifiedAbsence() = fixture { mount, file ->
        val selection = PreloadDocument.Selection(mount, "a111")
        Files.delete(file)
        val unknown = PreloadDocument.inspect(selection, { PreloadDocument.hostPath }, { true })
        assertEquals(CliReadback.FILE_NOT_READ, unknown.afterReadAttempt())
        assertNull(FlatpakCliLayout.registrationLine(true, false, unknown.afterReadAttempt()))
        assertNull(FlatpakCliLayout.registrationLine(true, false, CliReadback.CANCELLED))
        assertNull(FlatpakCliLayout.registrationLine(true, false, CliReadback.REPORTED_NO_CONFIG))
        Files.createFile(file)
        Files.setPosixFilePermissions(file, PosixFilePermissions.fromString("r--r--r--"))
        val actual = PreloadDocument.inspect(selection, { PreloadDocument.hostPath }, { true }).afterReadAttempt()
        assertEquals(CliReadback.ENTRY_ABSENT, actual)
        assertEquals(FlatpakCliLayout.expectedEntry, FlatpakCliLayout.registrationLine(true, false, actual))
    }

    @Test fun reportDistinctMountAndHostMappingFailuresWithoutTryingToReadTheFile() = fixture { mount, _ ->
        val selected = PreloadDocument.Selection(mount, "a111")
        val trace = mutableListOf<ReadbackStep>()
        val missing = PreloadDocument.inspect(selected, { error("must not call mapping") }, { false }, trace::add)
        assertEquals(CliReadback.FILE_NOT_READ, missing.afterReadAttempt())
        assertEquals(listOf(ReadbackStep.MOUNT_UNAVAILABLE), trace)
        trace.clear()
        assertEquals(CliReadback.WRONG_FILE, PreloadDocument.inspect(selected, { "/another/ld.so.preload" }, { true }, trace::add))
        assertEquals(listOf(ReadbackStep.HOST_MAPPING_WRONG), trace)
    }

    @Test fun mountedBytesMustHaveTheExactHostMappingAndStayStable() = fixture { mount, file ->
        val selection = PreloadDocument.Selection(mount, "a111")
        assertEquals(CliReadback.UNVERIFIED, PreloadDocument.inspect(selection, { PreloadDocument.hostPath }))
        assertEquals(CliReadback.WRONG_FILE, PreloadDocument.inspect(selection, { "/tmp/ld.so.preload" }, { true }))
        assertEquals(CliReadback.UNVERIFIED, PreloadDocument.inspect(selection, { null }, { true }))
        assertEquals(CliReadback.ENTRY_PRESENT, PreloadDocument.inspect(selection, { PreloadDocument.hostPath }, { true }))
        var calls = 0
        assertEquals(CliReadback.UNVERIFIED, PreloadDocument.inspect(selection, {
            if (++calls == 1) PreloadDocument.hostPath else "/tmp/replaced"
        }, { true }))
        calls = 0
        assertEquals(CliReadback.UNVERIFIED, PreloadDocument.inspect(selection, {
            if (++calls == 2) {
                val replacement = file.resolveSibling("replacement")
                Files.writeString(replacement, "unrelated.so\n")
                Files.setPosixFilePermissions(replacement, PosixFilePermissions.fromString("r--r--r--"))
                Files.move(replacement, file, java.nio.file.StandardCopyOption.REPLACE_EXISTING)
            }
            PreloadDocument.hostPath
        }, { true }))
        assertEquals(CliReadback.ENTRY_ABSENT, PreloadDocument.inspect(selection, { PreloadDocument.hostPath }, { true }))
    }

    @Test fun writableAndSymlinkSelectionsFailClosed() = fixture { mount, file ->
        val selection = PreloadDocument.Selection(mount, "a111")
        Files.setPosixFilePermissions(file, PosixFilePermissions.fromString("rw-r--r--"))
        assertEquals(CliReadback.UNVERIFIED, PreloadDocument.inspect(selection, { PreloadDocument.hostPath }, { true }))
        Files.delete(file)
        val elsewhere = Files.writeString(mount.resolve("nonportal"), "outerlockexec.so\n")
        Files.createSymbolicLink(file, elsewhere)
        assertEquals(CliReadback.UNVERIFIED, PreloadDocument.inspect(selection, { PreloadDocument.hostPath }, { true }))
    }

    private fun fixture(run: (Path, Path) -> Unit) {
        val mount = Files.createTempDirectory("outerlock-portal-readback-")
        try {
            val dir = Files.createDirectory(mount.resolve("a111"))
            val file = Files.writeString(dir.resolve("ld.so.preload"), "${FlatpakCliLayout.expectedEntry}\n")
            Files.setPosixFilePermissions(file, PosixFilePermissions.fromString("r--r--r--"))
            run(mount, file)
        } finally { mount.toFile().deleteRecursively() }
    }
}
