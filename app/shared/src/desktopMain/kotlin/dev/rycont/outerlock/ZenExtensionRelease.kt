package dev.rycont.outerlock

import java.net.HttpURLConnection
import java.net.URI
import java.nio.file.Files
import java.nio.file.Path
import java.nio.file.StandardCopyOption.ATOMIC_MOVE
import java.nio.file.StandardCopyOption.REPLACE_EXISTING
import java.nio.file.attribute.PosixFilePermissions
import java.security.MessageDigest
import java.util.HexFormat
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException
import org.freedesktop.dbus.DBusMatchRule
import org.freedesktop.dbus.DBusPath
import org.freedesktop.dbus.annotations.DBusInterfaceName
import org.freedesktop.dbus.connections.impl.DBusConnectionBuilder
import org.freedesktop.dbus.interfaces.DBus
import org.freedesktop.dbus.interfaces.DBusInterface
import org.freedesktop.dbus.types.UInt32
import org.freedesktop.dbus.types.Variant
import org.json.JSONObject

/** This Flatpak build offers one reviewed extension, never any arbitrary XPI from the catalog. */
internal object ZenExtensionRelease {
    internal const val VERSION = "1.2.0"
    private const val SIZE = 10_313
    private const val SHA256 = "8b8dd67a08127ed4737f4ab4ce535ef3305a32073d6886918d249f684009ca35"
    private const val MANIFEST_LIMIT = 65_536
    private const val XPI_PATH = "/releases/zen/outerlock-$VERSION.xpi"

    internal fun artifactUrl(manifest: ByteArray): URI {
        require(manifest.size <= MANIFEST_LIMIT)
        val item = JSONObject(manifest.toString(Charsets.UTF_8)).getJSONObject("zen")
        val path = item.getString("url")
        require(item.getString("versionName") == VERSION && item.getLong("size") == SIZE.toLong())
        require(item.getString("sha256").equals(SHA256, ignoreCase = true) && path == XPI_PATH)
        return URI(PublicRelease.MANIFEST).resolve(path)
    }

    internal fun browserUrl(artifact: URI): URI = URI(artifact.toASCIIString() + "?sha256=$SHA256")

    internal fun verifyXpi(bytes: ByteArray) {
        require(bytes.size == SIZE)
        require(HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes)) == SHA256)
    }

    private fun read(url: URI, limit: Int): ByteArray {
        val c = url.toURL().openConnection() as HttpURLConnection
        c.instanceFollowRedirects = false
        c.connectTimeout = 5_000
        c.readTimeout = 8_000
        c.useCaches = false
        try {
            check(c.responseCode == 200 && c.contentLengthLong <= limit)
            if (url.rawQuery != null) {
                check(c.getHeaderField("X-Outerlock-Verified-Sha256") == SHA256)
                check(c.contentType == "application/x-xpinstall")
            }
            return c.inputStream.use { it.readNBytes(limit + 1) }.also { check(it.size <= limit) }
        } finally {
            c.disconnect()
        }
    }

    internal fun prepare(cache: Path, get: (URI, Int) -> ByteArray = ::read): URI {
        val manifest = get(URI("${PublicRelease.MANIFEST}?zen=$VERSION"), MANIFEST_LIMIT)
        val url = browserUrl(artifactUrl(manifest))
        val bytes = get(url, SIZE)
        verifyXpi(bytes)
        val folder = cache.resolve("outerlock-zen")
        Files.createDirectories(folder)
        val dest = folder.resolve("outerlock-$VERSION.xpi")
        val stage = Files.createTempFile(folder, ".download-", ".tmp",
            PosixFilePermissions.asFileAttribute(PosixFilePermissions.fromString("rw-------")))
        try {
            Files.write(stage, bytes)
            Files.move(stage, dest, ATOMIC_MOVE, REPLACE_EXISTING)
        } finally {
            Files.deleteIfExists(stage)
        }
        return url
    }

    fun openFromFlatpak(onOpeningBrowser: () -> Unit = {}): ZenOpenResult {
        check(FlatpakDesktop.active)
        val cache = Path.of(checkNotNull(System.getenv("XDG_CACHE_HOME")))
        val url = prepare(cache)
        // Zen gets the digest-bound HTTPS resource, not a sandbox-specific document mount.
        onOpeningBrowser()
        return ZenInstallPortal.open(url)
    }
}

internal enum class ZenOpenResult { HANDED_OFF, CANCELLED, FAILED }

internal object ZenInstallPortal {
    private const val portal = "org.freedesktop.portal.Desktop"
    private const val portalPath = "/org/freedesktop/portal/desktop"
    private const val request = "org.freedesktop.portal.Request"

    @DBusInterfaceName("org.freedesktop.portal.OpenURI")
    interface OpenUri : DBusInterface {
        fun OpenURI(parent: String, uri: String, options: Map<String, @JvmSuppressWildcards Variant<*>>): DBusPath
    }

    @DBusInterfaceName(request)
    interface Request : DBusInterface {
        fun Close()
    }

    fun open(url: URI): ZenOpenResult = runCatching {
        DBusConnectionBuilder.forSessionBus().withShared(false).build().use { bus ->
            val names = bus.getRemoteObject("org.freedesktop.DBus", "/org/freedesktop/DBus", DBus::class.java)
            val owner = runCatching { names.GetNameOwner(portal) }.getOrElse {
                names.StartServiceByName(portal, UInt32(0))
                names.GetNameOwner(portal)
            }
            val opener = bus.getRemoteObject(owner, portalPath, OpenUri::class.java)
            val token = "outerlock_zen_" + UUID.randomUUID().toString().replace("-", "")
            val sender = bus.uniqueName.removePrefix(":").replace('.', '_')
            val path = "$portalPath/request/$sender/$token"
            val answer = CompletableFuture<Long>()
            bus.addGenericSigHandler(DBusMatchRule("signal", request, "Response", path)) { signal ->
                if (signal.source == owner && signal.path == path) {
                    answer.complete((signal.parameters.getOrNull(0) as? UInt32)?.toLong() ?: -1)
                }
            }.use {
                val reply = opener.OpenURI("", url.toASCIIString(), mapOf(
                    "handle_token" to Variant(token), "ask" to Variant(true),
                ))
                check(reply.path == path)
                val code = try {
                    answer.get(90, TimeUnit.SECONDS)
                } catch (e: TimeoutException) {
                    runCatching { bus.getRemoteObject(owner, path, Request::class.java).Close() }
                    throw e
                }
                check(names.GetNameOwner(portal) == owner)
                when (code) {
                    0L -> ZenOpenResult.HANDED_OFF
                    1L -> ZenOpenResult.CANCELLED
                    else -> ZenOpenResult.FAILED
                }
            }
        }
    }.getOrDefault(ZenOpenResult.FAILED)
}
