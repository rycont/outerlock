package dev.rycont.outerlock

private fun s(l: Boolean, r: Long?) = DecisionSignal(l, r)
private fun eq(a: Any?, b: Any?, m: String) { check(a == b) { "FAIL $m: got=$a want=$b" } }

internal val gateDecisionTests = listOf<Pair<String, () -> Unit>>(
    "phone ACCEPT: stale rev below floor rejected" to { eq(acceptSignal(12, null, s(false, 10), RevisionlessPolicy.ACCEPT), Accept.StaleRejected, "a") },
    "phone ACCEPT: newer rev accepted" to { eq(acceptSignal(10, null, s(false, 12), RevisionlessPolicy.ACCEPT), Accept.Accepted(s(false, 12)), "b") },
    "phone ACCEPT: no revision accepted (rev 0 = unknown)" to { eq(acceptSignal(12, null, s(true, null), RevisionlessPolicy.ACCEPT), Accept.Accepted(s(true, null)), "c") },
    "phone ACCEPT: floor 0 accepts" to { eq(acceptSignal(0, null, s(true, 3), RevisionlessPolicy.ACCEPT), Accept.Accepted(s(true, 3)), "d") },
    "unreadable" to { eq(acceptSignal(5, true, null, RevisionlessPolicy.ACCEPT), Accept.Unreadable, "e"); eq(acceptSignal(5, true, null, RevisionlessPolicy.REJECT_WHEN_PRIOR), Accept.Unreadable, "e2") },
    "desktop: no prior accepts" to { eq(acceptSignal(null, null, s(true, null), RevisionlessPolicy.REJECT_WHEN_PRIOR), Accept.Accepted(s(true, null)), "f") },
    "desktop: null rev with prior rejected" to { eq(acceptSignal(5, true, s(true, null), RevisionlessPolicy.REJECT_WHEN_PRIOR), Accept.StaleRejected, "g") },
    "desktop: lower rev rejected" to { eq(acceptSignal(5, true, s(true, 4), RevisionlessPolicy.REJECT_WHEN_PRIOR), Accept.StaleRejected, "h") },
    "desktop: same rev same locked accepted" to { eq(acceptSignal(5, true, s(true, 5), RevisionlessPolicy.REJECT_WHEN_PRIOR), Accept.Accepted(s(true, 5)), "i") },
    "desktop: same rev different locked = conflict" to { eq(acceptSignal(5, true, s(false, 5), RevisionlessPolicy.REJECT_WHEN_PRIOR), Accept.Conflict, "j") },
    "desktop: higher rev accepted" to { eq(acceptSignal(5, true, s(false, 6), RevisionlessPolicy.REJECT_WHEN_PRIOR), Accept.Accepted(s(false, 6)), "k") },
    "valve: before noon closed" to { eq(noonValve(ValveInput(false, false, s(true, 1), false, null, 1)), ValveResult(false, false, false, null), "l") },
    "valve: after noon server locked keeps shut and clears latch" to { eq(noonValve(ValveInput(true, false, s(true, 1), true, 1, 1)), ValveResult(false, true, false, null), "m") },
    "valve: after noon server unreachable opens and writes latch with last rev" to { eq(noonValve(ValveInput(true, false, null, false, null, 7)), ValveResult(true, false, true, 7), "n") },
    "valve: after noon server unlocked opens" to { eq(noonValve(ValveInput(true, false, s(false, 2), false, null, 2)), ValveResult(true, false, true, 2), "o") },
    "valve: existing latch not rewritten" to { eq(noonValve(ValveInput(true, false, null, true, 3, 9)), ValveResult(true, false, false, null), "p") },
    "valve: override past noon opens, writes latch like current code" to { eq(noonValve(ValveInput(true, true, s(true, 1), false, null, 1)), ValveResult(true, false, true, 1), "q") },
    "latch clears when remote unlocked" to { eq(shouldClearLatchAfterAccept(true, s(false, 5), 5), true, "r") },
    "latch clears when remote newer" to { eq(shouldClearLatchAfterAccept(true, s(true, 6), 5), true, "s") },
    "latch clears when remote locked same rev (12/10 fix)" to { eq(shouldClearLatchAfterAccept(true, s(true, 5), 5), true, "t") },
    "latch clears when latch rev unknown and remote locked" to { eq(shouldClearLatchAfterAccept(true, s(true, 6), null), true, "u") },
    "latch clears when remote locked older-or-same rev, latch rev 9" to { eq(shouldClearLatchAfterAccept(true, s(true, 5), 9), true, "u2") },
    "no latch nothing to clear" to { eq(shouldClearLatchAfterAccept(false, s(false, 5), 5), false, "u3") },
    "latch no remote no clear" to { eq(shouldClearLatchAfterAccept(true, null, 5), false, "v") },
    "desired: accepted locked -> LOCK" to { eq(desiredLock(Accept.Accepted(s(true, 1)), false), Desired.LOCK, "w") },
    "desired: accepted unlocked -> UNLOCK" to { eq(desiredLock(Accept.Accepted(s(false, 1)), false), Desired.UNLOCK, "x") },
    "desired: unreadable/stale/conflict/null -> KEEP" to { listOf(Accept.Unreadable, Accept.StaleRejected, Accept.Conflict, null).forEach { eq(desiredLock(it, false), Desired.KEEP, "y") } },
    "desired: valve open beats locked" to { eq(desiredLock(Accept.Accepted(s(true, 1)), true), Desired.UNLOCK, "z") },
)

fun main() {
    var failed = 0
    for ((n, t) in gateDecisionTests) {
        try { t(); println("PASS $n") } catch (e: Throwable) { failed++; println("FAIL $n: ${e.message}") }
    }
    println("gateDecision: ${gateDecisionTests.size - failed}/${gateDecisionTests.size}")
    if (failed > 0) kotlin.system.exitProcess(1)
}
