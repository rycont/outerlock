package dev.rycont.outerlock

import java.nio.file.Path
import java.util.concurrent.atomic.AtomicInteger
import org.freedesktop.dbus.annotations.DBusInterfaceName
import org.freedesktop.dbus.connections.IDisconnectCallback
import org.freedesktop.dbus.connections.impl.DBusConnection
import org.freedesktop.dbus.connections.impl.DBusConnectionBuilder
import org.freedesktop.dbus.interfaces.DBus
import org.freedesktop.dbus.interfaces.DBusInterface
import org.freedesktop.dbus.types.UInt32

@DBusInterfaceName("dev.rycont.Outerlock.WindowActivation")
interface OuterlockWindowActivation : DBusInterface {
    fun Show()
}

/** A session bus name, held for the entire lifetime of the enforcement owner. */
internal class DesktopInstance private constructor(
    private val bus: DBusConnection,
    private val state: AtomicInteger,
    private val activation: Activation,
) : AutoCloseable {
    private class Activation : OuterlockWindowActivation {
        private var pending = false
        private var listener: (() -> Unit)? = null

        override fun isRemote() = false
        override fun getObjectPath(): String = DesktopInstance.objectPath

        @Synchronized override fun Show() {
            val handler = listener
            if (handler == null) pending = true else handler()
        }

        @Synchronized fun listen(show: () -> Unit) {
            listener = show
            if (pending) {
                pending = false
                show()
            }
        }
    }

    fun listen(show: () -> Unit) = activation.listen(show)

    override fun close() {
        state.set(CLOSED)
        bus.close()
    }

    companion object {
        internal const val busName = "dev.rycont.Outerlock"
        internal const val objectPath = "/dev/rycont/Outerlock"
        private const val CONNECTING = 0
        private const val OWNER = 1
        private const val CLOSED = 2

        // systemd --user may not have a desktop's environment at boot. Use its existing
        // user bus if present, never auto-launch a second independent session bus.
        internal fun sessionAddress(environment: Map<String, String> = System.getenv()): String? {
            environment["DBUS_SESSION_BUS_ADDRESS"]?.takeIf { it.isNotBlank() }?.let { return it }
            return environment["XDG_RUNTIME_DIR"]?.takeIf { it.isNotBlank() }
                ?.let { Path.of(it) }?.takeIf { it.isAbsolute }
                ?.resolve("bus")?.toString()?.let { path ->
                    val escaped = path.toByteArray(Charsets.UTF_8).joinToString("") { byte ->
                        val c = byte.toInt() and 0xff
                        if (c in 'A'.code..'Z'.code || c in 'a'.code..'z'.code || c in '0'.code..'9'.code ||
                            c.toChar() in "_-/.") c.toChar().toString() else "%%%02x".format(c)
                    }
                    "unix:path=$escaped"
                }
        }

        private fun connect(address: String?, callback: IDisconnectCallback? = null): DBusConnection {
            require(address != null && address.startsWith("unix:") && ';' !in address) {
                "Outerlock needs a local D-Bus session bus; enforcement was not started"
            }
            val builder = DBusConnectionBuilder.forAddress(address).withShared(false)
            if (callback != null) builder.withDisconnectCallback(callback)
            return builder.transportConfig().withTimeout(2000).back().build()
        }

        private fun daemon(bus: DBusConnection) =
            bus.getRemoteObject("org.freedesktop.DBus", "/org/freedesktop/DBus", DBus::class.java)

        fun showExisting(address: String? = sessionAddress()): Boolean = runCatching {
            connect(address).use { bus ->
                val owner = daemon(bus).GetNameOwner(busName) // Do not auto-activate absent owners.
                bus.getRemoteObject(owner, objectPath, OuterlockWindowActivation::class.java).Show()
                true
            }
        }.getOrDefault(false)

        fun claim(
            address: String? = sessionAddress(),
            onOwnershipLost: () -> Unit,
        ): DesktopInstance? {
            val state = AtomicInteger(CONNECTING)
            fun disconnected() {
                if (state.getAndSet(CLOSED) == OWNER) onOwnershipLost()
            }
            val bus = connect(address, object : IDisconnectCallback {
                override fun clientDisconnect() = disconnected()
                override fun disconnectOnError(error: java.io.IOException) = disconnected()
                override fun exceptionOnTerminate(error: java.io.IOException) = disconnected()
            })
            try {
                val activation = Activation()
                // Export first, so a concurrent secondary can signal the window immediately.
                bus.exportObject(objectPath, activation)
                return when (daemon(bus).RequestName(busName, UInt32(DBus.DBUS_NAME_FLAG_DO_NOT_QUEUE.toLong())).toInt()) {
                    DBus.DBUS_REQUEST_NAME_REPLY_PRIMARY_OWNER -> {
                        check(state.compareAndSet(CONNECTING, OWNER) && bus.isConnected) { "D-Bus ownership was lost at startup" }
                        DesktopInstance(bus, state, activation)
                    }
                    DBus.DBUS_REQUEST_NAME_REPLY_EXISTS -> {
                        state.set(CLOSED)
                        bus.close()
                        null
                    }
                    else -> error("Unexpected D-Bus ownership reply; enforcement was not started")
                }
            } catch (error: Exception) {
                state.set(CLOSED)
                runCatching { bus.close() }
                throw error
            }
        }
    }
}
