import { entitiesFor } from './entities.mjs'
import { readLockedPolicySnapshot } from './compat.mjs'
import { validateBlocklist } from '../src/blocklist.js'
import { effectivePolicyOpen, isFullOpen } from '../src/manifest.js'
export async function readLockPolicySnapshot(
    db,
    now = Date.now(),
    mode = false,
) {
    const { m, list, rows, legacyRevisionValid } =
        await readLockedPolicySnapshot(db, now, mode)
    const validation = validateBlocklist(list)
    if (validation.error) throw new Error(validation.error)
    const valid = new Set(rows.map((item) => item.id))
    const listForPhone = entitiesFor(
        rows,
        validation.list,
        new Set(legacyRevisionValid ? effectivePolicyOpen(m, valid, now) : []),
    )
    return { locked: !isFullOpen(m.open), entities: listForPhone }
}
export async function readLockedProjection(db, now = Date.now(), mode = false) {
    return (await readLockPolicySnapshot(db, now, mode)).entities
}

// Owner display only. Read the current session and catalog together, and never
// advertise an item that another catalog entry still keeps locked.
export async function readOpenTargetsProjection(
    db,
    now = Date.now(),
    mode = false,
) {
    const { m, list, rows, legacyRevisionValid } =
        await readLockedPolicySnapshot(db, now, mode)
    const validation = validateBlocklist(list)
    if (validation.error) throw new Error(validation.error)
    const result = { asOf: now, fullOpenUntil: null, targets: [] }
    if (!legacyRevisionValid) return result
    const open = new Set(
        effectivePolicyOpen(m, new Set(rows.map((row) => row.id)), now),
    )
    if (!open.size) return result
    if (open.has('*')) return { ...result, fullOpenUntil: m.expiresAt }
    const key = ({ kind, id }) => kind + '\0' + id
    const stillLocked = new Set(
        entitiesFor(rows, validation.list, open).map(key),
    )
    return {
        ...result,
        targets: entitiesFor(rows, validation.list)
            .filter((target) => !stillLocked.has(key(target)))
            .map((target) => ({ ...target, expiresAt: m.expiresAt })),
    }
}
