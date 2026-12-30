package dev.rycont.outerlock

/** Pure, Android-free. Splits foreground time by the phone's own recorded lock-state timeline AT EVENT TIME. No billing, no I/O. */
internal enum class UsageState(val wire:String){LOCKED("locked"),UNLOCKED_GLOBAL("unlocked_global"),PARTIAL("partial"),TRANSITIONAL("transitional"),UNKNOWN("unknown")}
/** Whether usage events could be read for the span. "observed" with no foreground time means genuinely none observed; anything else means we do not know. */
internal enum class Availability(val wire:String){OBSERVED("observed"),PERMISSION_MISSING("permission_missing"),QUERY_NULL("query_returned_null"),EVENTS_UNAVAILABLE("events_unavailable"),UNKNOWN("unknown")}
internal data class UnavailableWindow(val fromMs:Long,val toMs:Long,val reason:Availability){ init{ require(toMs>fromMs && reason!=Availability.OBSERVED) } }
internal enum class Evidence(val wire:String){DEVICE_ENFORCED("device_enforced"),COMMANDED_ONLY("commanded_only"),NONE("none")}
internal data class StateSpan(val fromMs:Long,val toMs:Long,val state:UsageState,val evidence:Evidence,val sessionId:String?=null,val releasedTargets:Set<String> = emptySet(),val availability:Availability=Availability.OBSERVED,val quality:String?=null) {
    init { require(toMs>fromMs); require((state==UsageState.PARTIAL)==(releasedTargets.isNotEmpty())) }
}
internal enum class UsageEventType{RESUMED,PAUSED,SCREEN_OFF,SHUTDOWN}
/** Android reports RESUMED/PAUSED per ACTIVITY (package + class). Several activities, even of different packages, may be resumed at once; overlap is not assumed away. */
internal data class UsageEvent(val atMs:Long,val type:UsageEventType,val pkg:String?,val cls:String?=null)
internal data class UsageInterval(val span:StateSpan,val foregroundMs:Map<String,Long>)

internal object UsageIntervals {
    fun queryFinal(availability:Availability)=availability==Availability.OBSERVED
    fun safeSpan(from:Long,to:Long,state:UsageState,evidence:Evidence,session:String?,targets:Set<String>,availability:Availability):StateSpan {
      val bad=state==UsageState.PARTIAL && (targets.isEmpty()||session.isNullOrBlank())
      return StateSpan(from,to,if(bad)UsageState.UNKNOWN else state,if(bad)Evidence.NONE else evidence,if(bad)null else session,if(state==UsageState.PARTIAL&&!bad)targets else emptySet(),availability,if(!bad&&evidence==Evidence.DEVICE_ENFORCED)"heartbeat_two_readbacks_le_10min" else null)
    }
    /** states may be sparse/unordered; gaps inside [from,to) become UNKNOWN/NONE, overlaps are rejected (a state can't be two things). */
    fun tile(states:List<StateSpan>,from:Long,to:Long):List<StateSpan> {
        require(to>from)
        val sorted=states.filter { it.toMs>from && it.fromMs<to }.sortedBy { it.fromMs }
        val out=ArrayList<StateSpan>(); var cur=from
        for(s in sorted) {
            require(s.fromMs>=cur || out.isEmpty() && s.fromMs<from) { "overlapping lock states" }
            val a=maxOf(s.fromMs,from); val b=minOf(s.toMs,to)
            if(a>cur) out+=StateSpan(cur,a,UsageState.UNKNOWN,Evidence.NONE)
            out+=s.copy(fromMs=a,toMs=b); cur=b
        }
        if(cur<to) out+=StateSpan(cur,to,UsageState.UNKNOWN,Evidence.NONE)
        return out
    }
    /** Foreground per package = union of its activities' resumed spans (so two activities of one package are not double counted). Different packages may legitimately overlap (multi-window): the totals are NOT forced to fit wall time. SCREEN_OFF / SHUTDOWN close everything. An activity already resumed before `from` is NOT guessed. Still-open ones are clipped at `to`. */
    fun foreground(events:List<UsageEvent>,from:Long,to:Long):List<Triple<String,Long,Long>> {
        val open=HashMap<Pair<String,String>,Long>(); val perPkgOpen=HashMap<String,Int>(); val pkgSince=HashMap<String,Long>()
        val out=ArrayList<Triple<String,Long,Long>>()
        fun closeAct(k:Pair<String,String>,at:Long){ if(open.remove(k)==null) return; val p=k.first; val n=(perPkgOpen[p]?:1)-1
            if(n<=0){ perPkgOpen.remove(p); val s=pkgSince.remove(p)!!; val a=maxOf(s,from); val b=minOf(at,to); if(b>a) out+=Triple(p,a,b) } else perPkgOpen[p]=n }
        for(e in events.sortedBy { it.atMs }) {
            if(e.atMs>=to) break
            val k=(e.pkg?:"") to (e.cls?:"")
            when(e.type) {
                UsageEventType.RESUMED -> if(e.pkg!=null && k !in open) { open[k]=e.atMs; if((perPkgOpen[e.pkg]?:0)==0) pkgSince[e.pkg]=e.atMs; perPkgOpen[e.pkg]=(perPkgOpen[e.pkg]?:0)+1 }
                UsageEventType.PAUSED -> closeAct(k,e.atMs)
                UsageEventType.SCREEN_OFF, UsageEventType.SHUTDOWN -> for(key in open.keys.toList()) closeAct(key,e.atMs)
            }
        }
        for(key in open.keys.toList()) closeAct(key,to)
        return out
    }
    /** Split state spans at availability gaps; the unavailable parts carry their reason and never any foreground time. */
    fun withAvailability(tiled:List<StateSpan>,gaps:List<UnavailableWindow>):List<StateSpan> {
        val out=ArrayList<StateSpan>()
        for(s in tiled) {
            var cur=s.fromMs
            for(g in gaps.filter { it.toMs>s.fromMs && it.fromMs<s.toMs }.sortedBy { it.fromMs }) {
                val a=maxOf(g.fromMs,cur); val b=minOf(g.toMs,s.toMs); if(b<=a) continue
                if(a>cur) out+=s.copy(fromMs=cur,toMs=a); out+=s.copy(fromMs=a,toMs=b,availability=g.reason); cur=b
            }
            if(cur<s.toMs) out+=s.copy(fromMs=cur,toMs=s.toMs)
        }
        return out
    }
    fun split(events:List<UsageEvent>,states:List<StateSpan>,from:Long,to:Long,gaps:List<UnavailableWindow> = emptyList()):List<UsageInterval> {
        val tiled=withAvailability(tile(states,from,to),gaps); val fg=foreground(events,from,to)
        return tiled.map { s ->
            val m=HashMap<String,Long>()
            if(s.availability==Availability.OBSERVED) for((p,a,b) in fg) { val x=maxOf(a,s.fromMs); val y=minOf(b,s.toMs); if(y>x) m[p]=(m[p]?:0)+(y-x) }
            UsageInterval(s,m)
        }
    }
}
