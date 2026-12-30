package dev.rycont.outerlock
import org.junit.Assert.*
import org.junit.Test
class HomeCaptureRulesTest {
 @Test fun deniedOrApproximateRejected(){assertNotNull(HomeCaptureRules.problem(false,0,4f,37.0,127.0))}
 @Test fun nullFixRejected(){assertNotNull(HomeCaptureRules.problem(true,null,null,null,null))}
 @Test fun staleRejected(){assertNotNull(HomeCaptureRules.problem(true,30_001,4f,37.0,127.0))}
 @Test fun futureRejected(){assertNotNull(HomeCaptureRules.problem(true,-1,4f,37.0,127.0))}
 @Test fun invalidAccuracyRejected(){assertNotNull(HomeCaptureRules.problem(true,0,Float.NaN,37.0,127.0))}
 @Test fun invalidCoordinatesRejected(){assertNotNull(HomeCaptureRules.problem(true,0,4f,91.0,127.0))}
 @Test fun freshPreciseAccepted(){assertNull(HomeCaptureRules.problem(true,1_000,4f,37.0,127.0))}
 @Test fun poorAccuracyStillRequiresVisibleReview(){assertNull(HomeCaptureRules.problem(true,1_000,500f,37.0,127.0))}
}
