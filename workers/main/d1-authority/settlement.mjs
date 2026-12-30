// Pure prepaid interval arithmetic. No session identity, revision, transport,
// balance check, ledger insert, or authorization belongs in this module.
export function costUntil(now, end, numerator, denominator) {
    const divisor = BigInt(denominator) * 1000n
    const units =
        (BigInt(end) * BigInt(numerator)) / divisor -
        (BigInt(now) * BigInt(numerator)) / divisor
    const seconds = Number(units)
    if (!Number.isSafeInteger(seconds) || seconds < 0)
        throw new Error('unrepresentable cost')
    return seconds
}

// When no active prior interval exists there is no unused prepaid time to
// refund. The caller supplies endpoints already normalized to its clock.
export function planSettlement(now, prior, next) {
    const priorCost =
        prior === null
            ? 0
            : costUntil(now, prior.end, prior.numerator, prior.denominator)
    const upcoming = costUntil(now, next.end, next.numerator, next.denominator)
    return { priorCost, upcoming, delta: priorCost - upcoming }
}
