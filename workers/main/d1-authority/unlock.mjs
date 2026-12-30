import {
    accessValue,
    operationalSnapshot,
    writeAccessState,
} from './authority.mjs'

export const OWNER_SOCIAL = 'owner-social'
export const OWNER_EMERGENCY = 'owner-emergency'
const MAX_MS = 525600 * 60000

// The single owner unlock. The server, not the caller, decides the price: 1x
// while social mode is on, otherwise 2x (an emergency unlock, which may take
// the balance below zero). The caller repeats the price it showed the owner, so
// a mode change between the screen and the tap cannot silently raise it.
export const unlockRate = (social) => (social ? 1 : 2)

export async function applyUnlock(
    db,
    cmd,
    { social, now = Date.now(), shadow = false },
) {
    const { until, rate } = cmd ?? {}
    if (
        !Number.isSafeInteger(until) ||
        until <= now ||
        until - now > MAX_MS ||
        (rate !== 1 && rate !== 2)
    )
        return { status: 400, error: 'invalid_request' }
    const required = unlockRate(social)
    if (rate !== required)
        return { status: 409, error: 'rate_changed', rate: required }
    const current = await operationalSnapshot(
        (sql, ...args) => db.prepare(sql).bind(...args),
        shadow,
    ).first()
    if (!current) return { status: 503, error: 'unavailable' }
    if (current.closed_at === null && current.ends_at > now)
        return { status: 409, error: 'already_open' }
    const outcome = await writeAccessState(
        db,
        accessValue(required, 1, ['*'], until),
        {
            requireSessionId: current.id,
            requireInactive: true,
            accessSource: social ? OWNER_SOCIAL : OWNER_EMERGENCY,
            allowNegative: !social,
        },
        now,
        shadow,
    )
    if (outcome.result === 'applied')
        return {
            status: 200,
            until,
            rate: required,
            chargedSeconds: -outcome.deltaSeconds,
        }
    return outcome.result === 'insufficient'
        ? { status: 409, error: 'insufficient' }
        : { status: 409, error: 'state_changed' }
}
