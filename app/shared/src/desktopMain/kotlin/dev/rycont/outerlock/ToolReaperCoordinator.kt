package dev.rycont.outerlock

/** Adapter requires separate pending journals per tool. Existing mixed journal
 * migration must finish without resetting warning clocks before activation. */
internal data class VerifiedToolSelection(val revision:Long,val blocked:Set<String>)
internal interface OneToolReaper {
    fun enroll()
    fun cancel()
    fun check(stillBlocked:()->Boolean?)
}
internal class ToolReaperCoordinator(
    private val tools:Map<String,OneToolReaper>,
    private val migrationReady:()->Boolean,
    private val enrollment:ToolEnrollment,
) {
    init { require(tools.keys==setOf("vp","pnpm")) }
    fun reconcile(policy:VerifiedToolSelection) {
        check(migrationReady()) { "existing mixed reaper journal not reconciled" }
        require(policy.blocked.all { it in tools })
        tools.forEach { (tool,reaper) -> enrollment.reconcile(tool,tool in policy.blocked,reaper) }
    }
    fun cancelAll() {
        check(migrationReady())
        tools.forEach { (tool,reaper) -> enrollment.reconcile(tool,false,reaper) }
    }
    fun check(policy:VerifiedToolSelection,fresh:(String,Long)->Boolean?) {
        check(migrationReady())
        tools.filterKeys { it in policy.blocked }.forEach { (tool,reaper) -> reaper.check { fresh(tool,policy.revision) } }
    }
}
