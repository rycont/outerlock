// What the lock looks like from outside: the stored manifest with its effective
// open set (expiry and catalog validity already applied), so every client fails
// toward locked the same way.
import { sessionMode } from '../d1-authority/current-shadow.mjs'
import { syncPolicyProjection } from '../d1-authority/compat.mjs'
import { lockAuthority, readManifestState } from './lock-state.js'
import { effectiveOpen, isFullOpen } from './manifest.js'
import { getBlocklist, inventoryIds } from './blocklist.js'

async function manifestInventory(env) {
    const list = await getBlocklist(env)
    return { list, ids: inventoryIds(list) }
}

export async function manifestResponse(env) {
    if (env.AUTHORITY)
        return { ...(await readManifestState(env)), ts: Date.now() }
    let hinted = null
    try {
        hinted = await lockAuthority(env).readManifestHint()
    } catch (error) {
        console.error('manifest hint read failed; KV fallback', error.message)
    }
    const stored = hinted ?? (await readManifestState(env))
    if (!stored)
        return {
            schema: 1,
            revision: 0,
            open: [],
            reason: 'locked',
            sessionId: null,
            expiresAt: null,
            enteredAt: 0,
            ts: Date.now(),
        }
    const { ids } = await manifestInventory(env)
    return { ...stored, open: effectiveOpen(stored, ids), ts: Date.now() }
}

/** GET /lock */
export async function lockStatus(env) {
    const manifest = env.AUTHORITY
        ? await syncPolicyProjection(env.AUTHORITY, Date.now(), sessionMode(env))
        : await manifestResponse(env)
    const now = Date.now()
    return {
        locked: !isFullOpen(manifest.open),
        remainingMs:
            manifest.expiresAt === null
                ? null
                : Math.max(0, manifest.expiresAt - now),
        ts: now,
    }
}
