package dev.rycont.outerlock

internal actual fun darkThemeOverride(): Boolean? =
    System.getenv("OUTERLOCK_DARK")?.let { it == "1" || it == "true" }
