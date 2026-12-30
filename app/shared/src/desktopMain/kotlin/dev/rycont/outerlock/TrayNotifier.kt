package dev.rycont.outerlock

/** Observe actual lock transitions. The initial known state only sets the tray icon. */
class TrayNotifier {
    enum class Icon { UNKNOWN, LOCKED, UNLOCKED }
    data class LockChanged(val locked: Boolean)

    var icon: Icon = Icon.UNKNOWN
        private set

    fun observe(serverState: String): LockChanged? {
        val next = when (serverState) {
            "locked" -> Icon.LOCKED
            "unlocked" -> Icon.UNLOCKED
            else -> return null
        }
        val before = icon
        icon = next
        return if (before == Icon.UNKNOWN || before == next) null else LockChanged(next == Icon.LOCKED)
    }
}
