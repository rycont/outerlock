package dev.rycont.outerlock

/** Pure transition planner; persistence and notification are separate boundaries. */
internal data class ToolGraceEntry(
    val identity: String,
    val tool: String,
    val warnedAt: Long?,
    val termAt: Long? = null,
)
internal data class ToolGraceChange(
    val retained: List<ToolGraceEntry>,
    val needsWarning: List<ToolGraceEntry>,
)
internal object ToolGracePlan {
    fun reconcile(
        previous: List<ToolGraceEntry>,
        currentCandidates: List<ToolGraceEntry>,
        blockedTools: Set<String>,
    ): ToolGraceChange {
        require(blockedTools.all { it in setOf("vp", "pnpm") })
        val prior = previous.associateBy { it.identity }
        val candidates = currentCandidates.filter { it.tool in blockedTools }.distinctBy { it.identity }
        val entries = candidates.map { fresh ->
            val existing = prior[fresh.identity]
            if (existing != null && existing.tool == fresh.tool) existing
            else fresh.copy(warnedAt = null, termAt = null)
        }
        return ToolGraceChange(entries, entries.filter { it.warnedAt == null })
    }
    fun warningDelivered(entries: List<ToolGraceEntry>, identities: Set<String>, now: Long): List<ToolGraceEntry> =
        entries.map { if (it.identity in identities && it.warnedAt == null) it.copy(warnedAt = now) else it }
    fun due(entry: ToolGraceEntry, now: Long): Boolean = entry.warnedAt?.let { now - it >= 300 } ?: false
}
