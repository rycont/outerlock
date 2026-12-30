package dev.rycont.outerlock

import java.net.URI
import java.nio.ByteBuffer
import java.nio.channels.SeekableByteChannel
import java.nio.file.Files
import java.nio.file.LinkOption.NOFOLLOW_LINKS
import java.nio.file.Path
import java.nio.file.SecureDirectoryStream
import java.nio.file.StandardOpenOption.READ
import java.nio.file.attribute.BasicFileAttributeView
import java.nio.file.attribute.PosixFilePermission
import java.security.MessageDigest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import org.freedesktop.dbus.DBusMatchRule
import org.freedesktop.dbus.DBusPath
import org.freedesktop.dbus.annotations.DBusInterfaceName
import org.freedesktop.dbus.connections.impl.DBusConnectionBuilder
import org.freedesktop.dbus.interfaces.DBus
import org.freedesktop.dbus.interfaces.DBusInterface
import org.freedesktop.dbus.types.UInt32
import org.freedesktop.dbus.types.Variant
import org.slf4j.LoggerFactory

/** Evidence of text only. No result certifies library provenance, installation or execution. */
internal enum class CliReadback {
    UNVERIFIED, CANCELLED, WRONG_FILE, FILE_NOT_READ, REPORTED_NO_CONFIG,
    ENTRY_ABSENT, OTHER_HOOK_ENTRY, ENTRY_PRESENT, PREVIOUS_ENTRY_PRESENT;

    fun afterReadAttempt(): CliReadback = if (this == UNVERIFIED) FILE_NOT_READ else this

    fun afterSnapshotExpiry(): CliReadback = when (this) {
        ENTRY_PRESENT, PREVIOUS_ENTRY_PRESENT -> this
        else -> UNVERIFIED
    }
}

/** The kernel reports owners relative to the process's UID namespace. */
internal class FlatpakUidView private constructor(
    private val ranges: List<UidRange>,
    private val overflow: Long,
    private val self: Long,
) {
    private data class UidRange(val inside: Long, val parent: Long, val length: Long) {
        fun contains(uid: Long) = uid >= inside && uid - inside < length
    }

    fun permitsOnReadOnlyAppMount(uid: Long, readOnly: Boolean): Boolean {
        if (!readOnly || uid == self) return false
        if (uid == 0L) return ranges.any { it.inside == 0L && it.parent == 0L }
        // An overflow ID proves only that Flatpak could not map this owner. It is
        // not proof of root ownership on the host, which the UI still asks to check.
        return uid == overflow && ranges.none { it.contains(0L) || it.contains(overflow) }
    }

    companion object {
        private val fields = Regex("[ \t]+")
        private const val lastUid = 4294967294L

        fun parse(uidMap: String, overflow: Long, self: Long): FlatpakUidView? {
            if (uidMap.length > 65536 || overflow !in 1..lastUid || self !in 0..lastUid) return null
            val ranges = mutableListOf<UidRange>()
            for (line in uidMap.lineSequence().map(String::trim).filter(String::isNotEmpty)) {
                val nums = line.split(fields).map { it.toLongOrNull() ?: return null }
                if (nums.size != 3) return null
                val (inside, parent, count) = nums
                if (inside !in 0..lastUid || parent !in 0..lastUid || count !in 1..lastUid+1 ||
                    count - 1 > lastUid - inside || count - 1 > lastUid - parent) return null
                ranges += UidRange(inside, parent, count)
            }
            if (ranges.none { it.contains(self) }) return null
            return FlatpakUidView(ranges, overflow, self)
        }

        fun current(): FlatpakUidView? {
            val uidMap = Files.readString(Path.of("/proc/self/uid_map"))
            // proc sysctl files can report size zero; read one complete line via a buffer.
            val overflow = Files.newBufferedReader(Path.of("/proc/sys/kernel/overflowuid")).use {
                it.readLine()?.trim()?.toLongOrNull()
            } ?: return null
            val self = Files.newBufferedReader(Path.of("/proc/self/status")).use { status ->
                status.lineSequence().firstOrNull { it.startsWith("Uid:") }
                    ?.substringAfter(':')?.trim()?.split(fields)?.getOrNull(1)?.toLongOrNull()
            } ?: return null
            return parse(uidMap, overflow, self)
        }
    }
}

/** A layout hint and an exact config token, never proof of host ownership or eligibility. */
internal object FlatpakCliLayout {
    private const val app = "dev.rycont.Outerlock"
    private const val base = "/var/lib/flatpak/app/$app/x86_64/master"
    internal const val expectedEntry = "$base/active/files/share/outerlock/host-hook/outerlockexec.so"
    private val deploymentId = Regex("[0-9a-f]{64}")

    fun hasDefaultSystemLayout(text: String): Boolean {
        if (text.length > 16384) return false
        var section = ""
        val fields = mutableMapOf<Pair<String, String>, String>()
        for (raw in text.lineSequence()) {
            val line = raw.trim()
            if (line.startsWith('[') && line.endsWith(']')) {
                section = line.substring(1, line.length - 1)
            } else if (section == "Application" || section == "Instance") {
                val i = line.indexOf('=')
                if (i > 0) {
                    val key = section to line.substring(0, i)
                    if (fields.put(key, line.substring(i + 1)) != null) return false
                }
            }
        }
        val instance = "Instance"
        val commit = fields[instance to "app-commit"] ?: return false
        return fields["Application" to "name"] == app && deploymentId.matches(commit) &&
            fields[instance to "arch"] == "x86_64" && fields[instance to "branch"] == "master" &&
            fields[instance to "app-path"] == "$base/$commit/files" &&
            (instance to "original-app-path") !in fields
    }

    /** This checks the app's mounted payload only. It cannot vouch for the host link. */
    fun canOfferConditionalGuidance(
        flatpakInfo: Path = Path.of("/.flatpak-info"),
        appMount: Path = Path.of("/app"),
        uidView: () -> FlatpakUidView? = FlatpakUidView::current,
        mountedOwner: (Path) -> Pair<Long, Boolean> = { path ->
            val uid = Files.getAttribute(path, "unix:uid", NOFOLLOW_LINKS) as Int
            Integer.toUnsignedLong(uid) to Files.getFileStore(path).isReadOnly
        },
    ): Boolean = runCatching {
        if (Files.size(flatpakInfo) !in 1..16384 || !hasDefaultSystemLayout(Files.readString(flatpakInfo))) return false
        val ids = uidView() ?: return false
        val packageDir = appMount.resolve("share/outerlock/host-hook")
        val library = packageDir.resolve("outerlockexec.so")
        val manifest = packageDir.resolve("host-hook.json")
        fun packagedPath(path: Path): Boolean {
            val (uid, readOnly) = mountedOwner(path)
            return ids.permitsOnReadOnlyAppMount(uid, readOnly) &&
                Files.getPosixFilePermissions(path, NOFOLLOW_LINKS).none {
                    it == PosixFilePermission.GROUP_WRITE || it == PosixFilePermission.OTHERS_WRITE
                }
        }
        if (listOf(appMount, appMount.resolve("share"), appMount.resolve("share/outerlock"), packageDir)
                .any { !Files.isDirectory(it, NOFOLLOW_LINKS) || !packagedPath(it) }) return false
        if (!Files.isRegularFile(library, NOFOLLOW_LINKS) || !packagedPath(library) || Files.size(library) !in 64..1_048_576 ||
            !Files.isRegularFile(manifest, NOFOLLOW_LINKS) || !packagedPath(manifest) || Files.size(manifest) !in 1..4096
        ) return false
        val json = Json.parseToJsonElement(Files.readString(manifest)).jsonObject
        fun field(key: String) = json[key]?.jsonPrimitive?.content
        if (field("app_id") != app || field("flatpak_arch") != "x86_64" || field("flatpak_branch") != "master" ||
            field("artifact") != "outerlockexec.so" || field("elf_class") != "ELF64" || field("host_libc") != "glibc"
        ) return false
        val digest = MessageDigest.getInstance("SHA-256").digest(Files.readAllBytes(library))
            .joinToString("") { "%02x".format(it.toInt() and 0xff) }
        field("sha256") == digest
    }.getOrDefault(false)

    fun registrationLine(conditionalGuidance: Boolean, checking: Boolean, readback: CliReadback): String? =
        expectedEntry.takeIf { conditionalGuidance && !checking && readback == CliReadback.ENTRY_ABSENT }
}

/** Enum/numeric diagnostics only: never print URI strings, document IDs or file contents. */
internal enum class ReadbackStep {
    CONNECTING, DOCUMENTS_VERSION, OLD_DOCUMENTS_PORTAL,
    ADVERTISED_MOUNT, FLATPAK_ALIAS,
    CHOOSER_SENT, HANDLE_MISMATCH, RESPONSE_SIGNAL, RESPONSE_CODE, URI_UNAVAILABLE,
    PORTAL_OWNER_CHANGED, URI_OUTSIDE_DOCUMENT_SHAPE, DOCUMENT_ID_PARSED,
    MOUNT_UNAVAILABLE, USING_ALTERNATE_PORTAL_MOUNT, HOST_MAPPING_UNAVAILABLE, HOST_MAPPING_WRONG,
    SECURE_DIRECTORY_UNAVAILABLE, STAT_UNAVAILABLE, NOT_REGULAR_OR_UNSAFE,
    DOCUMENT_WRITABLE, READING, HOST_MAPPING_CHANGED, DOCUMENT_CHANGED,
    RESPONSE_TIMEOUT, FAILED, VERDICT,
}

internal enum class DocumentMountStatus { PORTAL_FUSE, OTHER_FILESYSTEM, UNAVAILABLE }

internal object PreloadDocument {
    const val hostPath = "/etc/ld.so.preload"
    private const val fileName = "ld.so.preload"
    private const val maxBytes = 64 * 1024
    // Treat portal IDs as opaque safe path segments. Older portals used hex;
    // newer ones also return mixed-case URL-safe IDs.
    private val docId = Regex("[A-Za-z0-9_-]{1,64}")
    private val separators = Regex("[ :\\t\\n]+")

    data class Selection(val mount: Path, val id: String)

    fun locate(uri: String, officialMount: Path): Selection? = runCatching {
        val parsed = URI(uri)
        require(parsed.scheme == "file" && parsed.rawAuthority.isNullOrEmpty() && parsed.rawQuery == null && parsed.rawFragment == null)
        val file = Path.of(parsed)
        require(file == file.normalize() && file.isAbsolute)
        val mount = listOf(officialMount, Path.of("/run/flatpak/doc")).distinct().firstOrNull {
            it.isAbsolute && it == it.normalize() && file.startsWith(it) && it.relativize(file).nameCount == 2
        } ?: return null
        val local = mount.relativize(file)
        require(docId.matches(local.getName(0).toString()) && local.getName(1).toString() == fileName)
        Selection(mount, local.getName(0).toString())
    }.getOrNull()

    fun validId(id: String): Boolean = docId.matches(id)

    fun pathString(bytes: ByteArray?): String? {
        if (bytes == null || bytes.isEmpty() || bytes.size > 4096) return null
        val end = if (bytes.last() == 0.toByte()) bytes.size - 1 else bytes.size
        if (bytes.take(end).any { it == 0.toByte() }) return null
        return decode(bytes.copyOf(end))
    }

    private fun decode(bytes: ByteArray): String? = runCatching {
        Charsets.UTF_8.newDecoder().decode(ByteBuffer.wrap(bytes)).toString()
    }.getOrNull()

    private fun readBounded(channel: SeekableByteChannel): ByteArray {
        val buf = ByteBuffer.allocate(maxBytes + 1)
        while (buf.hasRemaining()) {
            val n = channel.read(buf)
            if (n == -1) return buf.array().copyOf(buf.position())
            require(n > 0)
        }
        error("oversize loader configuration")
    }

    internal fun contents(bytes: ByteArray): CliReadback {
        if (bytes.size > maxBytes || bytes.any { it == 0.toByte() }) return CliReadback.UNVERIFIED
        // One-to-one byte mapping. glibc splits on colon, ASCII space, tab and LF;
        // CR and other whitespace are not separators, and # starts a comment.
        val text = bytes.toString(Charsets.ISO_8859_1)
        var otherHook = false
        for (line in text.splitToSequence('\n')) {
            for (entry in line.substringBefore('#').split(separators)) {
                if (entry == FlatpakCliLayout.expectedEntry) return CliReadback.ENTRY_PRESENT
                if (entry.substringAfterLast('/') == "outerlockexec.so") otherHook = true
            }
        }
        return if (otherHook) CliReadback.OTHER_HOOK_ENTRY else CliReadback.ENTRY_ABSENT
    }

    fun mountStatus(path: Path): DocumentMountStatus = runCatching {
        if (Files.getFileStore(path).type() == "fuse.portal") DocumentMountStatus.PORTAL_FUSE
        else DocumentMountStatus.OTHER_FILESYSTEM
    }.getOrDefault(DocumentMountStatus.UNAVAILABLE)

    /** The two mappings must match this exact portal document; a same-named file elsewhere is not accepted. */
    fun inspect(
        selection: Selection,
        hostPathFor: (String) -> String?,
        mountedByPortal: (Path) -> Boolean = { mountStatus(it) == DocumentMountStatus.PORTAL_FUSE },
        trace: (ReadbackStep) -> Unit = {},
    ): CliReadback = runCatching {
        fun reject(step: ReadbackStep, state: CliReadback = CliReadback.UNVERIFIED): CliReadback {
            trace(step)
            return state
        }
        if (!mountedByPortal(selection.mount)) return reject(ReadbackStep.MOUNT_UNAVAILABLE)
        val first = hostPathFor(selection.id) ?: return reject(ReadbackStep.HOST_MAPPING_UNAVAILABLE)
        if (first != hostPath) return reject(ReadbackStep.HOST_MAPPING_WRONG, CliReadback.WRONG_FILE)
        val name = Path.of(fileName)
        Files.newDirectoryStream(selection.mount).use { mountDir ->
            val secure = mountDir as? SecureDirectoryStream<Path> ?: return reject(ReadbackStep.SECURE_DIRECTORY_UNAVAILABLE)
            secure.newDirectoryStream(Path.of(selection.id), NOFOLLOW_LINKS).use { doc ->
                val view = doc.getFileAttributeView(name, BasicFileAttributeView::class.java, NOFOLLOW_LINKS)
                    ?: return reject(ReadbackStep.STAT_UNAVAILABLE)
                val pre = view.readAttributes()
                val item = selection.mount.resolve(selection.id).resolve(name)
                if (!pre.isRegularFile || pre.fileKey() == null || pre.size() > maxBytes) return reject(ReadbackStep.NOT_REGULAR_OR_UNSAFE)
                if (Files.isWritable(item)) return reject(ReadbackStep.DOCUMENT_WRITABLE)
                trace(ReadbackStep.READING)
                val bytes = doc.newByteChannel(name, setOf(READ, NOFOLLOW_LINKS)).use { channel ->
                    require(channel.size() == pre.size())
                    readBounded(channel)
                }
                if (hostPathFor(selection.id) != first) return reject(ReadbackStep.HOST_MAPPING_CHANGED)
                val post = view.readAttributes()
                if (post.fileKey() != pre.fileKey() || !post.isRegularFile ||
                    post.size() != pre.size() || post.lastModifiedTime() != pre.lastModifiedTime() || bytes.size.toLong() != post.size() ||
                    Files.isWritable(item)) return reject(ReadbackStep.DOCUMENT_CHANGED)
                contents(bytes)
            }
        }
    }.getOrElse {
        trace(ReadbackStep.FAILED)
        CliReadback.UNVERIFIED
    }
}

internal object FlatpakCliPortal {
    private const val portal = "org.freedesktop.portal.Desktop"
    private const val portalPath = "/org/freedesktop/portal/desktop"
    private const val request = "org.freedesktop.portal.Request"
    private const val docs = "org.freedesktop.portal.Documents"
    private const val docsPath = "/org/freedesktop/portal/documents"

    @DBusInterfaceName("org.freedesktop.portal.FileChooser")
    interface Chooser : DBusInterface {
        fun OpenFile(parent: String, title: String, options: Map<String, @JvmSuppressWildcards Variant<*>>): DBusPath
    }

    @DBusInterfaceName(docs)
    interface Documents : DBusInterface {
        fun GetMountPoint(): ByteArray
        fun GetHostPaths(docIds: List<String>): Map<String, ByteArray>
    }

    private val debug = System.getenv("OUTERLOCK_PORTAL_DEBUG") == "1"
    private val logger by lazy { LoggerFactory.getLogger("outerlock.portal.readback") }

    private fun log(step: ReadbackStep, detail: Any? = null) {
        if (!debug) return
        if (detail == null) logger.info("{}", step) else logger.info("{} {}", step, detail)
    }

    fun readback(onFound: (String) -> Unit = {}, onChooserResponse: () -> Unit = {}): CliReadback {
        val result = try {
            performReadback(onFound, onChooserResponse)
        } catch (_: java.util.concurrent.TimeoutException) {
            log(ReadbackStep.RESPONSE_TIMEOUT)
            CliReadback.UNVERIFIED
        } catch (_: Exception) {
            log(ReadbackStep.FAILED)
            CliReadback.UNVERIFIED
        }.afterReadAttempt()
        log(ReadbackStep.VERDICT, result)
        return result
    }

    /** Reuse the previous chooser grant if it is still available. Never opens a picker. */
    fun recheck(id: String): CliReadback {
        if (!PreloadDocument.validId(id)) return CliReadback.UNVERIFIED
        return runCatching {
            DBusConnectionBuilder.forSessionBus().withShared(false).build().use { bus ->
                val names = bus.getRemoteObject("org.freedesktop.DBus", "/org/freedesktop/DBus", DBus::class.java)
                val docOwner = runCatching { names.GetNameOwner(docs) }.getOrElse {
                    names.StartServiceByName(docs, UInt32(0)); names.GetNameOwner(docs)
                }
                val props = bus.getRemoteObject(docOwner, docsPath, org.freedesktop.dbus.interfaces.Properties::class.java)
                if (props.Get<UInt32>(docs, "version").toLong() < 5) return@use CliReadback.UNVERIFIED
                val document = bus.getRemoteObject(docOwner, docsPath, Documents::class.java)
                val mount = PreloadDocument.pathString(document.GetMountPoint())?.let(Path::of)
                    ?.takeIf { it.isAbsolute && it == it.normalize() } ?: return@use CliReadback.UNVERIFIED
                val selectedMount = listOf(mount, Path.of("/run/flatpak/doc")).firstOrNull {
                    PreloadDocument.mountStatus(it) == DocumentMountStatus.PORTAL_FUSE
                } ?: return@use CliReadback.UNVERIFIED
                PreloadDocument.inspect(PreloadDocument.Selection(selectedMount, id), { docId ->
                    if (names.GetNameOwner(docs) != docOwner) null
                    else PreloadDocument.pathString(document.GetHostPaths(listOf(docId))[docId])
                }, trace = { log(it) })
            }
        }.getOrDefault(CliReadback.UNVERIFIED)
    }

    private fun performReadback(onFound: (String) -> Unit, onChooserResponse: () -> Unit): CliReadback {
        fun reject(step: ReadbackStep, result: CliReadback = CliReadback.UNVERIFIED): CliReadback {
            log(step)
            return result
        }
        log(ReadbackStep.CONNECTING)
        return DBusConnectionBuilder.forSessionBus().withShared(false).build().use { bus ->
            val names = bus.getRemoteObject("org.freedesktop.DBus", "/org/freedesktop/DBus", DBus::class.java)
            fun owner(name: String): String = runCatching { names.GetNameOwner(name) }.getOrElse {
                names.StartServiceByName(name, UInt32(0)); names.GetNameOwner(name)
            }
            val docOwner = owner(docs)
            val document = bus.getRemoteObject(docOwner, docsPath, Documents::class.java)
            val props = bus.getRemoteObject(docOwner, docsPath, org.freedesktop.dbus.interfaces.Properties::class.java)
            val version = props.Get<UInt32>(docs, "version").toLong()
            log(ReadbackStep.DOCUMENTS_VERSION, version)
            if (version < 5) return reject(ReadbackStep.OLD_DOCUMENTS_PORTAL)
            val mount = PreloadDocument.pathString(document.GetMountPoint())?.let(Path::of)
                ?: return reject(ReadbackStep.MOUNT_UNAVAILABLE)
            val portalOwner = owner(portal)
            val chooser = bus.getRemoteObject(portalOwner, portalPath, Chooser::class.java)
            val token = "outerlock_" + UUID.randomUUID().toString().replace("-", "")
            val sender = bus.uniqueName.removePrefix(":").replace('.', '_')
            val path = "$portalPath/request/$sender/$token"
            val answer = CompletableFuture<Pair<Long, String?>>()
            bus.addGenericSigHandler(DBusMatchRule("signal", request, "Response", path)) { signal ->
                if (signal.source != portalOwner || signal.path != path) return@addGenericSigHandler
                log(ReadbackStep.RESPONSE_SIGNAL)
                val data = signal.parameters
                val code = (data.getOrNull(0) as? UInt32)?.toLong() ?: -1
                val choices = data.getOrNull(1) as? Map<*, *>
                val uris = (choices?.get("uris") as? Variant<*>)?.value
                val uri = when (uris) {
                    is List<*> -> uris.singleOrNull()
                    is Array<*> -> uris.singleOrNull()
                    else -> null
                } as? String
                answer.complete(code to uri)
            }.use {
                val selected = chooser.OpenFile("", "호스트의 로더 설정 파일 확인 (읽기 전용)", mapOf(
                    "handle_token" to Variant(token), "multiple" to Variant(false),
                    "directory" to Variant(false), "accept_label" to Variant("내용만 확인"),
                    "current_folder" to Variant("/etc\u0000".toByteArray()),
                ))
                log(ReadbackStep.CHOOSER_SENT)
                if (selected.path != path) return reject(ReadbackStep.HANDLE_MISMATCH)
                val (code, uri) = answer.get(90, TimeUnit.SECONDS)
                onChooserResponse()
                log(ReadbackStep.RESPONSE_CODE, code)
                if (code == 1L) return CliReadback.CANCELLED
                if (code != 0L || uri == null) return reject(ReadbackStep.URI_UNAVAILABLE)
                if (names.GetNameOwner(portal) != portalOwner) return reject(ReadbackStep.PORTAL_OWNER_CHANGED)
                if (debug) {
                    log(ReadbackStep.ADVERTISED_MOUNT, PreloadDocument.mountStatus(mount))
                    log(ReadbackStep.FLATPAK_ALIAS, PreloadDocument.mountStatus(Path.of("/run/flatpak/doc")))
                }
                val selection = PreloadDocument.locate(uri, mount)
                    ?: return reject(ReadbackStep.URI_OUTSIDE_DOCUMENT_SHAPE, CliReadback.WRONG_FILE)
                log(ReadbackStep.DOCUMENT_ID_PARSED)
                // A portal can name its advertised host path even when Flatpak exposes
                // only the documented sandbox alias. Use the same selected ID and still
                // require a real portal mount and the exact Documents API host mapping.
                val alias = Path.of("/run/flatpak/doc")
                val alternate = if (selection.mount == alias) mount else alias
                val effective = if (alternate != selection.mount &&
                    PreloadDocument.mountStatus(selection.mount) == DocumentMountStatus.UNAVAILABLE &&
                    PreloadDocument.mountStatus(alternate) == DocumentMountStatus.PORTAL_FUSE
                ) {
                    log(ReadbackStep.USING_ALTERNATE_PORTAL_MOUNT)
                    selection.copy(mount = alternate)
                } else selection
                PreloadDocument.inspect(effective, { id ->
                    if (names.GetNameOwner(docs) != docOwner) null else PreloadDocument.pathString(document.GetHostPaths(listOf(id))[id])
                }, trace = { log(it) }).also { if (it == CliReadback.ENTRY_PRESENT) onFound(effective.id) }
            }
        }
    }
}
