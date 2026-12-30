package dev.rycont.outerlock

import org.junit.Assert.*
import org.junit.Test

class SelectedScopeTest {
    @Test fun lockedReadbackExpectsEveryDesiredAndManagedPackage() {
        val managed = setOf("example.first", "example.second", "com.android.vending")
        val desired = setOf("example.second", "com.android.vending")
        assertEquals(desired to setOf("example.first"), SelectedScope.readback(desired, managed, true))
    }
    @Test fun unlockedReadbackExpectsAllManagedPackagesReleased() {
        val managed = setOf("example.first", "example.second")
        assertEquals(emptySet<String>() to managed, SelectedScope.readback(managed, managed, false))
    }
}

private typealias O = SelectedScope.Obs
class SelectedVerdictTest {
    @Test fun absentManagedPackagesAreNotMismatchButAreReported() {
        val v = SelectedScope.judge(setOf("a", "miraeasset"), setOf("b"), mapOf("a" to O.RESTRICTED, "miraeasset" to O.ABSENT, "b" to O.USABLE))
        assertTrue(v.ok); assertEquals(setOf("miraeasset"), v.absent); assertTrue(v.releasedAbsent.isEmpty())
    }
    @Test fun releasedAbsentIsFlagged() {
        val v = SelectedScope.judge(setOf("a"), setOf("navershopping"), mapOf("a" to O.RESTRICTED, "navershopping" to O.ABSENT))
        assertEquals(setOf("navershopping"), v.releasedAbsent)
    }
    @Test fun queryErrorAndMissingObservationFailClosed() {
        assertFalse(SelectedScope.judge(setOf("a"), emptySet(), mapOf("a" to O.QUERY_ERROR)).ok)
        assertFalse(SelectedScope.judge(setOf("a"), emptySet(), emptyMap()).ok)
    }
    @Test fun wrongStateIsMismatch() {
        val v = SelectedScope.judge(setOf("a"), setOf("b"), mapOf("a" to O.USABLE, "b" to O.RESTRICTED))
        assertFalse(v.ok); assertEquals(setOf("a", "b"), v.mismatches)
    }
}

class SelectedClassifyTest {
    private val S = SelectedScope
    @Test fun missingPackageNeedsPositiveNullLookup() {
        assertEquals(SelectedScope.Obs.ABSENT, S.classify(false, null, null))
        assertEquals(SelectedScope.Obs.QUERY_ERROR, S.classify(null, null, null))
    }
    @Test fun unsuspendedAloneIsNotUsable() {
        assertEquals(SelectedScope.Obs.QUERY_ERROR, S.classify(true, false, null))
        assertEquals(SelectedScope.Obs.QUERY_ERROR, S.classify(true, null, 1))
        assertEquals(SelectedScope.Obs.QUERY_ERROR, S.classify(true, false, 2))
        assertEquals(SelectedScope.Obs.QUERY_ERROR, S.classify(true, false, 4))
    }
    @Test fun effectiveStates() {
        assertEquals(SelectedScope.Obs.USABLE, S.classify(true, false, 0, true))
        assertEquals(SelectedScope.Obs.USABLE, S.classify(true, false, 1, true))
        assertEquals(SelectedScope.Obs.RESTRICTED, S.classify(true, true, 1))
        assertEquals(SelectedScope.Obs.RESTRICTED, S.classify(true, false, 3, false, true))
        assertEquals(SelectedScope.Obs.RESTRICTED, S.classify(true, true, 3))
    }
}

class SelectedEffectiveEnabledTest {
 @Test fun defaultWithoutEffectiveEnabledIsNotUsable() {
  assertEquals(SelectedScope.Obs.QUERY_ERROR,SelectedScope.classify(true,false,0))
  assertEquals(SelectedScope.Obs.QUERY_ERROR,SelectedScope.classify(true,false,0,false))
  assertEquals(SelectedScope.Obs.QUERY_ERROR,SelectedScope.classify(true,false,1,false))
  assertEquals(SelectedScope.Obs.USABLE,SelectedScope.classify(true,false,0,true))
 }
}

class SelectedRestrictionModeTest {
 @Test fun disabledOrdinaryPackageDoesNotProveSuspension(){
  assertEquals(SelectedScope.Obs.QUERY_ERROR,SelectedScope.classify(true,false,3,false))
  assertEquals(SelectedScope.Obs.RESTRICTED,SelectedScope.classify(true,true,0,true))
 }
 @Test fun storeMustUseDisabledVerifierException(){
  assertEquals(SelectedScope.Obs.RESTRICTED,SelectedScope.classify(true,false,3,false,true))
  assertEquals(SelectedScope.Obs.QUERY_ERROR,SelectedScope.classify(true,true,3,false,true))
 }
}
