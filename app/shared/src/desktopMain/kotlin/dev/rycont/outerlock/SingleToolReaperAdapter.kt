package dev.rycont.outerlock

internal class SingleToolReaperAdapter(
    private val delegate:LockTransitionReaper,
    private val tool:String,
):OneToolReaper {
    init{require(tool in setOf("vp","pnpm"))}
    override fun enroll()=delegate.onNewLock(setOf(tool))
    override fun cancel()=delegate.cancel()
    override fun check(stillBlocked:()->Boolean?)=delegate.checkTargets { target ->
        if(target.tool!=tool) false else stillBlocked()
    }
}
