package dev.rycont.outerlock

/**
 * 폰(GateCore)과 데스크톱(NativeDesktopPolicy)이 따로 구현하던 순수 판정 규칙.
 * 플랫폼 의존 0. 집행(Curbox/Shizuku/네트워크 훅/Play Store 거래)은 기기별로 남는다.
 * 2026-12-09 공통화 2단계 A: 현행 동작을 보존하는 파라미터로 시작한다(통일은 별도 결정).
 */
data class DecisionSignal(val locked: Boolean, val revision: Long?)

/** 세대 정보가 없는 신호(revision==null 또는 0)를 어떻게 다루나. 폰 현행=ACCEPT, 데스크톱 현행=REJECT_WHEN_PRIOR. */
enum class RevisionlessPolicy { ACCEPT, REJECT_WHEN_PRIOR }

sealed class Accept {
    data class Accepted(val signal: DecisionSignal) : Accept()
    /** 이미 적용한 세대보다 낡았거나(또는 세대 정보가 없어 거부) 버린다. */
    object StaleRejected : Accept()
    /** 같은 세대에서 locked가 다르다. 데이터 손상 신호. */
    object Conflict : Accept()
    /** 읽기 실패/모호. */
    object Unreadable : Accept()
}

/**
 * 신호 수용.
 * - next==null → Unreadable.
 * - 폰(ACCEPT): revision>0 이고 prior>0 이고 revision<prior 이면 StaleRejected, 그 외 수용.
 * - 데스크톱(REJECT_WHEN_PRIOR): prior가 있으면 next.revision이 null이거나 prior보다 작을 때 StaleRejected,
 *   같은 세대에서 locked가 다르면 Conflict. prior가 없으면 수용.
 * priorLocked는 충돌 검사용(데스크톱만 의미 있음, 폰은 null).
 */
fun acceptSignal(prior: Long?, priorLocked: Boolean?, next: DecisionSignal?, policy: RevisionlessPolicy): Accept {
    next ?: return Accept.Unreadable
    return when (policy) {
        RevisionlessPolicy.ACCEPT -> {
            val rev = next.revision ?: 0L
            val floor = prior ?: 0L
            if (rev > 0 && floor > 0 && rev < floor) Accept.StaleRejected else Accept.Accepted(next)
        }
        RevisionlessPolicy.REJECT_WHEN_PRIOR -> {
            if (prior == null) return Accept.Accepted(next)
            val rev = next.revision ?: return Accept.StaleRejected
            if (rev < prior) return Accept.StaleRejected
            if (rev == prior && priorLocked != null && next.locked != priorLocked) return Accept.Conflict
            Accept.Accepted(next)
        }
    }
}

data class ValveInput(
    val noonPast: Boolean,
    val overridePresent: Boolean,
    /** 서버가 응답했으면 그 신호, 못 읽었으면 null. */
    val server: DecisionSignal?,
    val latchExists: Boolean,
    /** 래치에 기록된 세대(없거나 모르면 null). */
    val latchRevision: Long?,
    /** 래치를 새로 쓸 때 기록할 마지막 수용 세대. */
    val lastAcceptedRevision: Long?,
)

data class ValveResult(
    /** 밸브가 열려 있다(=강제 해제). */
    val open: Boolean,
    val clearLatch: Boolean,
    val writeLatch: Boolean,
    val latchRevisionToWrite: Long?,
)

/**
 * 정오 밸브(데스크톱). 서버가 죽었거나 안 닿을 때를 위한 안전장치.
 * - 정오 이후, override 없고, 서버가 응답하며 locked면 밸브는 닫힘 + 이전 래치 제거.
 * - 정오 이후 그 외(불통/unlocked)면 밸브 열림, 래치가 없으면 새로 씀.
 * - override가 있으면 항상 열림.
 */
fun noonValve(i: ValveInput): ValveResult {
    val serverHoldsLock = i.noonPast && !i.overridePresent && i.server?.locked == true
    val noonExpired = i.noonPast && !serverHoldsLock
    val clear = serverHoldsLock && i.latchExists
    val write = noonExpired && !i.latchExists
    return ValveResult(
        open = i.overridePresent || noonExpired,
        clearLatch = clear,
        writeLatch = write,
        latchRevisionToWrite = if (write) i.lastAcceptedRevision else null,
    )
}

/**
 * 수용된 원격 신호 뒤 래치 정리 규칙(데스크톱): 래치가 있고 서버 신호를 수용했으면 항상 회수한다.
 * 래치는 서버를 못 읽는 동안(부팅 직후 네트워크 미준비 등)의 정오 밸브가 남긴 임시 흔적일 뿐이다.
 * 서버가 응답하면 서버가 권위이므로(unlocked면 서버가 이미 풀었고, locked면 해제 사유가 없다) 남길 이유가 없다.
 * 12/10 수정: 예전엔 "원격 세대가 래치보다 새로울 때만" 회수해서, 정오 해제가 스킵돼 세대가 그대로인 날
 * 재부팅 뒤 걸린 래치가 서버 locked를 읽어도 영구히 남았다. latchRevision은 호환을 위해 받지만 쓰지 않는다.
 */
@Suppress("UNUSED_PARAMETER")
fun shouldClearLatchAfterAccept(latchExists: Boolean, remote: DecisionSignal?, latchRevision: Long?): Boolean =
    latchExists && remote != null

enum class Desired { LOCK, UNLOCK, KEEP }

/**
 * 원하는 상태. 밸브가 열려 있거나 래치가 살아 있으면 UNLOCK(밸브 우선).
 * 그 외 수용된 신호면 그 locked, 수용 못 했거나 읽기 실패면 KEEP(fail-keep: 잠그지도 풀지도 않음).
 */
fun desiredLock(accepted: Accept?, valveOpenOrLatched: Boolean): Desired {
    if (valveOpenOrLatched) return Desired.UNLOCK
    return when (accepted) {
        is Accept.Accepted -> if (accepted.signal.locked) Desired.LOCK else Desired.UNLOCK
        else -> Desired.KEEP
    }
}
