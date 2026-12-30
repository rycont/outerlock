import {
    accessValue,
    writeAccessState,
    operationalSnapshot,
} from '../d1-authority/authority.mjs'
import { OWNER_SOCIAL } from '../d1-authority/unlock.mjs'
const key = 'social-mode:v1'
const result = (result) => ({ result })
export async function readSocialMode(storage) {
    return (await storage.get(key))?.enabled === true
}
export async function setSocialModeFromMail(storage, cmd, now = Date.now()) {
    const { enabled, receiveTime, id } = cmd ?? {}
    if (
        typeof enabled !== 'boolean' ||
        !Number.isSafeInteger(receiveTime) ||
        now - receiveTime > 300000 ||
        receiveTime - now > 60000 ||
        !/^[a-f0-9]{64}$/.test(id ?? '')
    )
        return result('invalid')
    const old = await storage.get(key)
    if (old?.id === id) return { ...result('unchanged'), enabled: old.enabled }
    if (
        old &&
        (receiveTime <= old.receiveTime || receiveTime <= (old.disabledAt ?? 0))
    )
        return result('stale')
    await storage.put(key, {
        enabled,
        receiveTime,
        id,
        armedAt: enabled
            ? old?.enabled
                ? (old.armedAt ?? old.receiveTime)
                : now
            : null,
    })
    return {
        ...result(old?.enabled === enabled ? 'unchanged' : 'applied'),
        enabled,
    }
}
export async function disarmSocial(
    db,
    storage,
    { now = Date.now(), shadow = false } = {},
) {
    const mode = await storage.get(key)
    const old = await operationalSnapshot(
        (sql) => db.prepare(sql),
        shadow,
    ).first()
    if (!old) return result('unavailable')
    const owned =
        old.closed_at === null &&
        old.ends_at > now &&
        JSON.parse(old.source_json).accessSource === OWNER_SOCIAL
    if (owned) {
        const closed = await writeAccessState(
            db,
            accessValue(1, 1, [], now),
            { requireSessionId: old.id },
            now,
            shadow,
        )
        if (!['applied', 'unchanged'].includes(closed.result)) return closed
    }
    if (mode?.enabled) {
        // Preserve mail ordering/dedup history. OFF is not an activation event.
        await storage.put(key, {
            ...mode,
            enabled: false,
            disabledAt: now,
        })
    }
    return result(mode?.enabled || owned ? 'applied' : 'unchanged')
}
export async function handleSocialOff(req, { run }) {
    const out = (body, status = 200, headers = {}) =>
        Response.json(body, {
            status,
            headers: { 'cache-control': 'no-store', ...headers },
        })
    if (req.method !== 'POST')
        return out({ error: 'method_not_allowed' }, 405, { allow: 'POST' })
    const outcome = await run()
    return ['applied', 'unchanged'].includes(outcome.result)
        ? out(outcome)
        : out({ error: 'unavailable' }, 503)
}
