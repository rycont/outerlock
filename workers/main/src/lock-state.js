import { sessionMode } from '../d1-authority/current-shadow.mjs'
import { syncProjection } from '../d1-authority/compat.mjs'
import {
    MANIFEST_KV_KEY,
    MANIFEST_SCHEMA,
    RATES_KV_KEY,
    validateManifest,
} from './manifest.js'

// Shared Worker-side adapter. All callers use the existing phone Relay instance.
export function lockAuthorityId(env) {
    return env.RELAY.idFromName('phone')
}
export function lockAuthority(env) {
    return env.RELAY.get(lockAuthorityId(env))
}

// KV `manifest` is the authority. A missing or invalid stored manifest reads as
// locked (fail-safe): normalize() returns null and callers treat that as open=[].
export async function readManifestState(env) {
    if (env.AUTHORITY)
        return syncProjection(env.AUTHORITY, Date.now(), sessionMode(env))
    let raw = null
    try {
        raw = await env.LOCK.get(MANIFEST_KV_KEY, 'json')
    } catch {}
    if (!raw) return null
    const validation = validateManifest(raw)
    return validation.error ? null : validation.manifest
}

// Monotonic revision, same rule as the legacy lock_rev writer.
export async function writeManifestState(env, manifest) {
    const prior = await readManifestState(env)
    const lastRev = prior?.revision ?? 0
    let rev = Date.now()
    if (rev <= lastRev) rev = lastRev + 1
    const validation = validateManifest({
        schema: MANIFEST_SCHEMA,
        ...manifest,
        revision: rev,
    })
    if (validation.error)
        throw new Error(
            'refusing to store invalid manifest: ' + validation.error,
        )
    await env.LOCK.put(MANIFEST_KV_KEY, JSON.stringify(validation.manifest))
    return validation.manifest
}

export async function readRates(env) {
    try {
        const result = await env.LOCK.get(RATES_KV_KEY, 'json')
        if (result && typeof result === 'object') return result
    } catch {}
    return {}
}
