package dev.rycont.outerlock

import java.net.URI

/** Public distribution catalog; configurable state URLs cannot redirect a binary update. */
object PublicRelease {
    private const val ORIGIN = "https://outerlock.rycont.workers.dev"
    const val MANIFEST = "$ORIGIN/releases/manifest"
    private val hash = Regex("[0-9A-Fa-f]{64}")
    private val file = Regex("[0-9A-Za-z][0-9A-Za-z._-]*")

    fun androidArtifact(path: String, sha256: String): String? {
        if (!hash.matches(sha256)) return null
        val prefix = "/releases/android/"
        if (!path.startsWith(prefix) || !file.matches(path.removePrefix(prefix))) return null
        return URI(ORIGIN).resolve(path).toASCIIString()
    }
}
