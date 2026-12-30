package dev.rycont.outerlock

/** Expected and observed package states for the authenticated selected-release path. */
internal object SelectedScope {
    fun readback(desired: Set<String>, managed: Set<String>, locked: Boolean): Pair<Set<String>, Set<String>> =
        if (locked) desired to (managed - desired) else emptySet<String>() to managed

    /** Physical observation of one visible package. Absent = confirmed not installed; QueryError = could not tell. */
    enum class Obs { RESTRICTED, USABLE, ABSENT, QUERY_ERROR }
    /** Pure classification of RAW facts read for the one device user (0). exists: null = the lookup itself failed.
     * effective restricted = suspended OR enabled-setting DISABLED_USER(3); usable = installed AND not suspended AND
     * enabled-setting DEFAULT(0)/ENABLED(1). Anything else (DISABLED(2), DISABLED_UNTIL_USED(4), unknown, null) fails closed. */
    fun classify(exists: Boolean?, suspended: Boolean?, enabledSetting: Int?, effectiveEnabled: Boolean? = null, disableOnly: Boolean = false): Obs = when {
        exists == null -> Obs.QUERY_ERROR
        !exists -> Obs.ABSENT
        suspended == null || enabledSetting == null -> Obs.QUERY_ERROR
        disableOnly && !suspended && enabledSetting == 3 -> Obs.RESTRICTED
        !disableOnly && suspended -> Obs.RESTRICTED
        (enabledSetting == 0 || enabledSetting == 1) && effectiveEnabled == true -> Obs.USABLE
        else -> Obs.QUERY_ERROR
    }
    data class Verdict(val ok: Boolean, val absent: Set<String>, val releasedAbsent: Set<String>, val errors: Set<String>, val mismatches: Set<String>)

    /** Absent packages are neither restricted nor usable: not a mismatch, never advertised as usable, base ledger untouched.
     * A missing observation counts as QUERY_ERROR (fail closed). A released target that is absent is reported, not accepted. */
    fun judge(expectRestricted: Set<String>, expectReleased: Set<String>, observed: Map<String, Obs>): Verdict {
        val absent = mutableSetOf<String>(); val errors = mutableSetOf<String>(); val bad = mutableSetOf<String>()
        for (pkg in expectRestricted + expectReleased) {
            when (observed[pkg] ?: Obs.QUERY_ERROR) {
                Obs.ABSENT -> absent += pkg
                Obs.QUERY_ERROR -> errors += pkg
                Obs.RESTRICTED -> if (pkg !in expectRestricted) bad += pkg
                Obs.USABLE -> if (pkg !in expectReleased) bad += pkg
            }
        }
        return Verdict(errors.isEmpty() && bad.isEmpty(), absent, absent intersect expectReleased, errors, bad)
    }
}
