package dev.rycont.outerlock

/** Sample agreement is evidence at two instants, not continuous physical proof. */
data class UsageProofSample(val wallMs:Long,val elapsedMs:Long,val state:String,val revision:Long,val evidence:String,val boot:Int,val sessionId:String?=null,val releasedTargets:List<String> = emptyList())
data class UsageProofSpan(val fromMs:Long,val toMs:Long,val state:String,val evidence:String,val sessionId:String?=null,val releasedTargets:List<String> = emptyList())
object UsageProofTimeline {
 const val MAX_GAP_MS=10*60*1000L // TickReceiver 3min; idle delivery can be about9min. Longer gaps remain unknown.
 fun intervals(samples:List<UsageProofSample>,from:Long,to:Long):List<UsageProofSpan>{
  require(to>from)
  val candidates=samples.zipWithNext().mapNotNull{(a,b)->
   val dt=b.wallMs-a.wallMs;val de=b.elapsedMs-a.elapsedMs
   val same=a.boot>=0&&a.boot==b.boot&&a.state==b.state&&a.revision==b.revision&&a.sessionId==b.sessionId&&a.releasedTargets==b.releasedTargets
   if(dt<=0||dt>MAX_GAP_MS||de<=0||kotlin.math.abs(dt-de)>2000||!same||a.evidence!="device_enforced"||b.evidence!="device_enforced")null
   else UsageProofSpan(maxOf(from,a.wallMs),minOf(to,b.wallMs),a.state,"device_enforced",a.sessionId,a.releasedTargets).takeIf{it.toMs>it.fromMs}
  }.sortedBy{it.fromMs}
  val out=mutableListOf<UsageProofSpan>();var cursor=from
  for(s in candidates){if(s.fromMs<cursor)continue;if(s.fromMs>cursor)out+=UsageProofSpan(cursor,s.fromMs,"unknown","none");out+=s;cursor=s.toMs}
  if(cursor<to)out+=UsageProofSpan(cursor,to,"unknown","none")
  return out
 }
}
