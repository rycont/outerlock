package dev.rycont.outerlock

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

internal const val PLAY_STORE = "com.android.vending"
private val packageName = Regex("[A-Za-z][A-Za-z0-9_]*(?:\\.[A-Za-z][A-Za-z0-9_]*)+")

/** /locked is already the result of all server lock and release decisions. */
internal fun androidBlockList(body: String): Set<String>? = EntityStateClient.parse(body)
    ?.ids(EntityKind.Android)?.takeIf { ids -> ids.size <= 2048 && ids.all(packageName::matches) }?.toSet()

internal fun <T> whenPlayStoreOpen(packages: Set<String>?, confirmOnPhone: (Set<String>) -> Boolean, proceed: () -> T): T? {
    if (packages == null || PLAY_STORE in packages || !confirmOnPhone(packages)) return null
    return proceed()
}

// A failed read is never an empty/open policy.
internal fun readPhonePolicy(context: Context): Set<String>? = runCatching {
    val c = URL(EntityStateClient.readUrl(Prefs.url(context))).openConnection() as HttpURLConnection
    c.instanceFollowRedirects = false
    c.connectTimeout = 5_000
    c.readTimeout = 5_000
    try {
        if (c.responseCode != 200) return null
        val body = c.inputStream.use { input ->
            val out = java.io.ByteArrayOutputStream()
            val buffer = ByteArray(8192)
            while (true) {
                val size = input.read(buffer)
                if (size < 0) break
                if (out.size() + size > 1_048_576) return null
                out.write(buffer, 0, size)
            }
            out.toByteArray()
        }
        androidBlockList(body.toString(Charsets.UTF_8))
    } finally { c.disconnect() }
}.getOrNull()

/** Curbox owns the configured group only; website rules must not be rewritten. */
internal fun applyCurboxPackages(context: Context, group: String, packages: Set<String>): Boolean {
    val c = Curbox.connect(context) ?: return false
    c.use {
        if (!it.isGranted || it.apiVersion() < 7) return false
        fun stored(): Set<String>? = runCatching {
            val rows = JSONArray(it.list("FOCUS_GROUP_DETAILS") ?: return null)
            val item = (0 until rows.length()).map(rows::getJSONObject).singleOrNull { row -> row.optString("id") == group }
                ?: return null
            if (item.optString("blockMode") != "BLOCK_SELECTED") return null
            val names = item.getJSONArray("packages")
            (0 until names.length()).map(names::getString).toSet()
        }.getOrNull()
        val before = stored() ?: return false
        if (before == packages) return true
        if (it.saveFocusGroup(group, packages.sorted(), websites = null) != "OK") return false
        return stored() == packages
    }
}

/** The install check must not assume a different active focus group leaves Play open. */
internal fun verifyManagedFocusOrIdle(context: Context, group: String): Boolean = runCatching {
    val c = Curbox.connect(context) ?: return false
    c.use {
        if (!it.isGranted) return false
        val focus = JSONObject(it.query("FOCUS_ACTIVE") ?: return false)
        when (focus.optString("active")) {
            "false" -> true
            "true" -> focus.optString("focus_group").let { active ->
                active.isNotBlank() && (active == group || active == Prefs.groupName(context))
            }
            else -> false
        }
    }
}.getOrDefault(false)
