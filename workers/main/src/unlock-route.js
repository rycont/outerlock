// One endpoint for the unlock session: read the current state, create an
// unlock, or lock now by asking for an end time that is not in the future.
import { readOpenTargetsProjection } from '../d1-authority/locked-projection.mjs'
import { syncPolicyProjection } from '../d1-authority/compat.mjs'
import { sessionMode } from '../d1-authority/current-shadow.mjs'
import { readAccessWritePrecondition } from '../d1-authority/authority.mjs'
import { isFullOpen } from './manifest.js'
import { lockTag } from './lock-actions.js'

const out = (body, status = 200) =>
    Response.json(body, { status, headers: { 'cache-control': 'no-store' } })

async function readJson(request) {
    try {
        const body = await request.json()
        return body && typeof body === 'object' && !Array.isArray(body)
            ? body
            : null
    } catch {
        return null
    }
}

async function readView(env, run) {
    const now = Date.now()
    const terms = await run('session', 'unlock-terms')
    if (terms?.status && terms.status !== 200) {
        const { status, ...rest } = terms
        return out(rest, status)
    }
    const manifest = env.AUTHORITY
        ? await syncPolicyProjection(env.AUTHORITY, now, sessionMode(env))
        : null
    const projection = env.AUTHORITY
        ? await readOpenTargetsProjection(env.AUTHORITY, now, sessionMode(env))
        : { asOf: now, fullOpenUntil: null, targets: [] }
    const expiresAt =
        projection.fullOpenUntil ??
        (projection.targets.length
            ? Math.max(...projection.targets.map((target) => target.expiresAt))
            : null)
    return out({
        locked: manifest ? !isFullOpen(manifest.open) : true,
        relockAt: expiresAt,
        remainingMs: expiresAt === null ? null : Math.max(0, expiresAt - now),
        rate: terms.rate,
        fullOpenUntil: projection.fullOpenUntil,
        targets: projection.targets,
        asOf: now,
    })
}

export async function handleUnlock(request, env, run) {
    if (!env.AUTHORITY) return out({ error: 'unavailable' }, 503)
    if (request.method === 'GET') return readView(env, run)
    if (request.method !== 'POST')
        return out({ error: 'method_not_allowed' }, 405)
    const body = await readJson(request)
    if (!body) return out({ error: 'invalid_request' }, 400)
    const { until, rate } = body
    // until is not in the future: close the session now. Locking never charges,
    // and the price in the request is irrelevant.
    if (Number.isSafeInteger(until) && until <= Date.now()) {
        const snapshot = await readAccessWritePrecondition(
            env.AUTHORITY,
            Date.now(),
            sessionMode(env),
        )
        if (snapshot.result !== 'ready')
            return out({ error: 'unavailable' }, 503)
        const result = await run('session', 'lock', lockTag(snapshot.ifCurrent))
        const { status = 200, ...rest } = result ?? {}
        return out(rest, status)
    }
    const result = await run('session', 'unlock', { until, rate })
    const { status = 200, ...rest } = result ?? {}
    return out(rest, status)
}
