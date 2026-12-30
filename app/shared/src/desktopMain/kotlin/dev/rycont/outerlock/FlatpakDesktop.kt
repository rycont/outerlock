package dev.rycont.outerlock

import java.io.File
import java.nio.file.Path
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

/** Flatpak owns updates and the login session owns app lifetime. The host writers are not granted access. */
internal object FlatpakDesktop {
    val active get() = File("/.flatpak-info").isFile
    private const val PORTAL = "org.freedesktop.portal.Desktop"
    private const val PORTAL_PATH = "/org/freedesktop/portal/desktop"
    private const val REQUEST = "org.freedesktop.portal.Request"

    @DBusInterfaceName("org.freedesktop.portal.Background")
    interface Background : DBusInterface {
        fun RequestBackground(parentWindow: String, options: Map<String, @JvmSuppressWildcards Variant<*>>): DBusPath
    }

    private fun requestLoginAutostart(): FlatpakLoginAutostart.Result = DBusConnectionBuilder.forSessionBus().build().use { bus ->
        val dbus = bus.getRemoteObject("org.freedesktop.DBus", "/org/freedesktop/DBus", DBus::class.java)
        val owner = runCatching { dbus.GetNameOwner(PORTAL) }.getOrElse {
            dbus.StartServiceByName(PORTAL, UInt32(0))
            dbus.GetNameOwner(PORTAL)
        }
        val service = bus.getRemoteObject(PORTAL, PORTAL_PATH, Background::class.java)
        val token = "outerlock_" + UUID.randomUUID().toString().replace("-", "")
        val sender = bus.uniqueName.removePrefix(":").replace('.', '_')
        val path = "$PORTAL_PATH/request/$sender/$token"
        val result = CompletableFuture<FlatpakLoginAutostart.Result>()
        // Subscribe before calling: a backend can respond before the method call returns.
        bus.addGenericSigHandler(DBusMatchRule("signal", REQUEST, "Response", path)) { signal ->
            if (signal.source != owner || signal.path != path) return@addGenericSigHandler
            val values = signal.parameters
            val code = (values.getOrNull(0) as? UInt32)?.toLong()
            val options = values.getOrNull(1) as? Map<*, *>
            result.complete(when {
                code == 0L && (options?.get("autostart") as? Variant<*>)?.value == true &&
                    (options["background"] as? Variant<*>)?.value == true -> FlatpakLoginAutostart.Result.ENABLED
                code == 0L || code == 1L -> FlatpakLoginAutostart.Result.DECLINED
                else -> FlatpakLoginAutostart.Result.UNAVAILABLE
            })
        }.use {
            val handle = service.RequestBackground("", mapOf(
                "handle_token" to Variant(token),
                "reason" to Variant("로그인할 때 Outerlock을 백그라운드에서 열어요."),
                "autostart" to Variant(true),
                "commandline" to Variant(listOf("outerlock", "--background"), "as"),
            ))
            check(handle.path == path) { "Portal returned an unexpected request path" }
            result.get(90, TimeUnit.SECONDS)
        }
    }

    fun enableLoginAutostart() {
        val config = System.getenv("XDG_CONFIG_HOME")?.takeIf { it.isNotBlank() } ?: return
        runCatching {
            FlatpakLoginAutostart(Path.of(config)).ensure(::requestLoginAutostart)
        }.onFailure {
            // A denied/unsupported portal must never stop the app or local policy publishing.
            System.err.println("[Outerlock] login autostart not confirmed: ${it.javaClass.simpleName}")
        }
    }
}
