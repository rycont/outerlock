package dev.rycont.outerlock

import org.freedesktop.dbus.DBusPath
import org.freedesktop.dbus.annotations.DBusBoundProperty
import org.freedesktop.dbus.annotations.DBusInterfaceName
import org.freedesktop.dbus.annotations.DBusProperty
import org.freedesktop.dbus.annotations.Position
import org.freedesktop.dbus.connections.impl.DBusConnection
import org.freedesktop.dbus.connections.impl.DBusConnectionBuilder
import org.freedesktop.dbus.interfaces.DBus
import org.freedesktop.dbus.interfaces.DBusInterface
import org.freedesktop.dbus.messages.DBusSignal
import org.freedesktop.dbus.Struct
import org.freedesktop.dbus.types.UInt32

/**
 * org.kde.StatusNotifierItem 직접 구현. Wayland 세션에는 XEmbed 트레이 호스트가 없어
 * AWT SystemTray가 "supported"라고 답하면서도 아이콘을 실제로 표시하지 못한다
 * (xflip 실측: _NET_SYSTEM_TRAY_S0 소유자 없음, SNI watcher 등록 목록에 우리 항목 없음).
 * Plasma 트레이는 SNI(dbus)를 소비하므로 여기서 직접 등록한다.
 *
 * 메뉴(dbusmenu)는 구현하지 않는다: 좌클릭(Activate)과 우클릭(ContextMenu) 모두 창을 연다.
 */
object SniTray {

    class SniPixmap(
        @Position(0) @JvmField val width: Int,
        @Position(1) @JvmField val height: Int,
        @Position(2) @JvmField val pixels: ByteArray,
    ) : Struct()

    class SniToolTip(
        @Position(0) @JvmField val iconName: String,
        @Position(1) @JvmField val iconPixmap: List<SniPixmap>,
        @Position(2) @JvmField val title: String,
        @Position(3) @JvmField val subTitle: String,
    ) : Struct()

    @DBusInterfaceName("org.kde.StatusNotifierWatcher")
    interface StatusNotifierWatcher : DBusInterface {
        fun RegisterStatusNotifierItem(service: String)
    }

    @DBusInterfaceName("org.kde.StatusNotifierItem")
    interface StatusNotifierItem : DBusInterface {
        fun Activate(x: Int, y: Int)
        fun SecondaryActivate(x: Int, y: Int)
        fun ContextMenu(x: Int, y: Int)
        fun Scroll(delta: Int, orientation: String)
        @DBusBoundProperty(access = DBusProperty.Access.READ)
        fun getCategory(): String
        @DBusBoundProperty(access = DBusProperty.Access.READ)
        fun getId(): String
        @DBusBoundProperty(access = DBusProperty.Access.READ)
        fun getTitle(): String
        @DBusBoundProperty(access = DBusProperty.Access.READ)
        fun getStatus(): String
        @DBusBoundProperty(access = DBusProperty.Access.READ)
        fun getWindowId(): UInt32
        @DBusBoundProperty(access = DBusProperty.Access.READ)
        fun getIconName(): String
        @DBusBoundProperty(access = DBusProperty.Access.READ)
        fun getIconPixmap(): List<SniPixmap>
        @DBusBoundProperty(access = DBusProperty.Access.READ)
        fun getToolTip(): SniToolTip
        @DBusBoundProperty(access = DBusProperty.Access.READ)
        fun getMenu(): DBusPath
        @DBusBoundProperty(access = DBusProperty.Access.READ)
        fun getItemIsMenu(): Boolean

        class NewIcon(path: String) : DBusSignal(path)
        class NewToolTip(path: String) : DBusSignal(path)
        class NewStatus(path: String, status: String) : DBusSignal(path, status)
    }

    class Item(private val onActivate: () -> Unit) : StatusNotifierItem {
        @Volatile var icon: TrayNotifier.Icon = TrayNotifier.Icon.UNKNOWN
        @Volatile var tip: String = "Outerlock"

        override fun isRemote() = false
        override fun getObjectPath() = "/StatusNotifierItem"
        override fun Activate(x: Int, y: Int) = onActivate()
        override fun SecondaryActivate(x: Int, y: Int) = onActivate()
        override fun ContextMenu(x: Int, y: Int) = onActivate()
        override fun Scroll(delta: Int, orientation: String) {}
        override fun getCategory() = "ApplicationStatus"
        override fun getId() = "outerlock"
        override fun getTitle() = "Outerlock"
        override fun getStatus() = "Active"
        override fun getWindowId() = UInt32(0)
        override fun getIconName() = ""
        override fun getIconPixmap() = listOf(
            toPixmap(drawTrayIconImage(icon, 48)),
            toPixmap(drawTrayIconImage(icon, 22)),
        )
        override fun getToolTip() = SniToolTip("", emptyList(), tip, "")
        override fun getMenu() = DBusPath("/NO_DBUSMENU")
        override fun getItemIsMenu() = false
    }

    class Handle(private val conn: DBusConnection, private val item: Item, private val recheck: Thread) {
        /** 아이콘/툴팁이 바뀌었을 때 watcher가 다시 읽도록 신호를 보낸다. */
        fun update(icon: TrayNotifier.Icon, tooltip: String) {
            runCatching {
                item.icon = icon
                item.tip = tooltip
                conn.sendMessage(StatusNotifierItem.NewIcon("/StatusNotifierItem"))
                conn.sendMessage(StatusNotifierItem.NewToolTip("/StatusNotifierItem"))
            }
        }
        fun close() {
            recheck.interrupt()
            runCatching { conn.disconnect() }
        }
    }

    /** 세션 버스에 SNI 항목을 등록한다. 실패(버스 없음, watcher 없음 등) 시 null. */
    fun start(onActivate: () -> Unit): Handle? = runCatching {
        val conn = DBusConnectionBuilder.forSessionBus().build()
        val pid = ProcessHandle.current().pid()
        val busName = if (FlatpakDesktop.active) "dev.rycont.Outerlock.Tray" else "org.kde.StatusNotifierItem-outerlock-$pid-1"
        conn.requestBusName(busName)
        val item = Item(onActivate)
        conn.exportObject("/StatusNotifierItem", item)
        val watcher = conn.getRemoteObject(
            "org.kde.StatusNotifierWatcher", "/StatusNotifierWatcher", StatusNotifierWatcher::class.java,
        )
        watcher.RegisterStatusNotifierItem(busName)
        println("[Outerlock] SNI tray registered as $busName")
        // watcher(Plasma)가 재시작돼 이름 소유자가 바뀌면 우리 등록이 사라지므로 다시 등록한다.
        // watcher(Plasma) 재시작 시 재등록. dbus 신호 수신은 환경에 따라 불안정할 수 있어
        // (테스트 버스에서 NameOwnerChanged 미전달 확인) 느린 소유자 확인 타이머로 자가 복구한다.
        // 기본 120초: Plasma 재시작은 드문 사건이고 실패해도 집행에는 영향이 없다.
        val recheckSeconds = (System.getProperty("outerlock.sniRecheckSeconds") ?: "120").toLongOrNull() ?: 120L
        var lastWatcherOwner = runCatching {
            conn.getRemoteObject("org.freedesktop.DBus", "/org/freedesktop/DBus", DBus::class.java)
                .GetNameOwner("org.kde.StatusNotifierWatcher")
        }.getOrNull()
        val recheck = Thread({
            while (!Thread.currentThread().isInterrupted) {
                try {
                    Thread.sleep(recheckSeconds * 1000)
                } catch (_: InterruptedException) {
                    break
                }
                val owner = runCatching {
                    conn.getRemoteObject("org.freedesktop.DBus", "/org/freedesktop/DBus", DBus::class.java)
                        .GetNameOwner("org.kde.StatusNotifierWatcher")
                }.getOrNull()
                if (owner != null && lastWatcherOwner != null && owner != lastWatcherOwner) {
                    runCatching {
                        conn.getRemoteObject(
                            "org.kde.StatusNotifierWatcher", "/StatusNotifierWatcher", StatusNotifierWatcher::class.java,
                        ).RegisterStatusNotifierItem(busName)
                        println("[Outerlock] SNI tray re-registered after watcher restart")
                    }
                }
                if (owner != null) lastWatcherOwner = owner
            }
        }, "outerlock-sni-recheck")
        recheck.isDaemon = true
        recheck.start()
        Handle(conn, item, recheck)
    }.onFailure {
        println("[Outerlock] SNI tray unavailable: ${it.javaClass.simpleName}")
    }.getOrNull()

    private fun toPixmap(image: java.awt.image.BufferedImage): SniPixmap {
        val w = image.width
        val h = image.height
        val out = ByteArray(w * h * 4)
        var i = 0
        for (y in 0 until h) {
            for (x in 0 until w) {
                val v = image.getRGB(x, y)
                out[i++] = (v ushr 24).toByte() // A
                out[i++] = (v ushr 16).toByte() // R
                out[i++] = (v ushr 8).toByte() // G
                out[i++] = v.toByte() // B
            }
        }
        return SniPixmap(w, h, out)
    }
}
