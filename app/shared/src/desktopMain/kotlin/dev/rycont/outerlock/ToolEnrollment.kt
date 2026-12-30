package dev.rycont.outerlock

internal data class ToolEpoch(val blocked:Boolean,val enrollment:String)
internal interface ToolEpochStore {
    fun read(tool:String):ToolEpoch?
    fun write(tool:String,epoch:ToolEpoch)
}
/** Durable enrollment intent before reaper callback, complete after success.
 * Same blocked epoch never re-enrolls after its pending identities drain. */
internal class ToolEnrollment(private val store:ToolEpochStore) {
    fun reconcile(tool:String,blocked:Boolean,reaper:OneToolReaper) {
        val prior=store.read(tool)
        if(!blocked) {
            reaper.cancel()
            store.write(tool,ToolEpoch(false,"complete"))
            return
        }
        if(prior?.blocked==true && prior.enrollment=="complete")return
        store.write(tool,ToolEpoch(true,"pending"))
        reaper.enroll()
        store.write(tool,ToolEpoch(true,"complete"))
    }
}
