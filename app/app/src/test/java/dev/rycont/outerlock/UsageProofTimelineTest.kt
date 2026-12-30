package dev.rycont.outerlock
import org.junit.Test
import org.junit.Assert.*
class UsageProofTimelineTest {
 private fun s(t:Long,state:String="locked",rev:Long=1,boot:Int=1,evidence:String="device_enforced",elapsed:Long=t)=UsageProofSample(t,elapsed,state,rev,evidence,boot)
 @Test fun prehistoryAndTailUnknown(){val r=UsageProofTimeline.intervals(listOf(s(100),s(200)),0,300);assertEquals(listOf("unknown","locked","unknown"),r.map{it.state});assertEquals(100L,r[1].fromMs);assertEquals(200L,r[1].toMs)}
 @Test fun gapBootClockCommandAllBreakProof(){for(a in listOf(listOf(s(0),s(700001)),listOf(s(100),s(200,boot=2)),listOf(s(100),s(200,elapsed=3000)),listOf(s(100),s(150,evidence="commanded_only"),s(200))))assertTrue(UsageProofTimeline.intervals(a,0,800000).all{it.state=="unknown"})}
 @Test fun changedRevisionOrStateNotBridged(){assertTrue(UsageProofTimeline.intervals(listOf(s(0),s(100,rev=2),s(200,"unlocked_global")),0,300).all{it.state=="unknown"})}
 @Test fun malformedPartialFallsBackUnknown(){val s=UsageIntervals.safeSpan(0,100,UsageState.PARTIAL,Evidence.DEVICE_ENFORCED,"x",emptySet(),Availability.OBSERVED);assertEquals(UsageState.UNKNOWN,s.state);assertEquals(Evidence.NONE,s.evidence);assertNull(s.quality)}
 @Test fun anchorUnknownDoesNotForceRetry(){assertTrue(UsageIntervals.queryFinal(Availability.OBSERVED));assertFalse(UsageIntervals.queryFinal(Availability.PERMISSION_MISSING));assertFalse(UsageIntervals.queryFinal(Availability.QUERY_NULL))}
 @Test fun premidnightForegroundClipsAtDayStart(){val ev=listOf(UsageEvent(-100,UsageEventType.RESUMED,"test.app","A"),UsageEvent(100,UsageEventType.PAUSED,"test.app","A"));val out=UsageIntervals.split(ev,emptyList(),0,200);assertEquals(100L,out.single().foregroundMs["test.app"])}
 @Test fun algorithmActivityUnionSplitAndUnavailable(){val e=listOf(UsageEvent(10,UsageEventType.RESUMED,"test.app","A"),UsageEvent(20,UsageEventType.RESUMED,"test.app","B"),UsageEvent(50,UsageEventType.PAUSED,"test.app","A"),UsageEvent(80,UsageEventType.SCREEN_OFF,null));val r=UsageIntervals.split(e,listOf(StateSpan(0,40,UsageState.LOCKED,Evidence.DEVICE_ENFORCED)),0,100);assertEquals(30L,r[0].foregroundMs["test.app"]);assertEquals(40L,r[1].foregroundMs["test.app"]);val missing=UsageIntervals.split(e,listOf(StateSpan(0,100,UsageState.UNKNOWN,Evidence.NONE,availability=Availability.PERMISSION_MISSING)),0,100);assertTrue(missing.single().foregroundMs.isEmpty())}
}
