package dev.rycont.outerlock

/** Preserve delivered warning/grace and identity. No process probes or signals. */
internal data class LegacyReaperRecord(val boot:String,val notified:Boolean,val due:Long,val targets:List<LegacyReaperTarget>)
internal data class LegacyReaperTarget(val pid:Long,val start:Long,val name:String,val termAt:Long,val exe:String,val script:String)
internal object ReaperMigrationPlan {
    fun split(old:LegacyReaperRecord):Map<String,LegacyReaperRecord> {
        require(old.targets.all { it.name.substringBefore("(") in setOf("vp","pnpm") })
        return setOf("vp","pnpm").associateWith { tool -> old.copy(targets=old.targets.filter{it.name.substringBefore("(")==tool}) }
    }
}
