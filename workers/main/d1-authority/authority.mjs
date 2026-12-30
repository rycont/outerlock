import {
    advanceCurrentSession,
    compareCurrentSession,
    mirrorCurrentSession,
    shadowGuard,
    strictShadow,
} from './current-shadow.mjs'
import { costUntil, planSettlement } from './settlement.mjs'
export { costUntil } from './settlement.mjs'
const NOW = () => Date.now()
const groupPattern = /^[a-zA-Z0-9:._-]{1,100}$/
const status = (code, data = {}) => ({ result: code, ...data })
const safe = (item) => Number.isSafeInteger(item) && item >= 0
const currentId = (mode) =>
    mode === 'primary'
        ? '(SELECT session_id FROM access_current WHERE singleton=1)'
        : "(SELECT id FROM sessions WHERE kind='normal' ORDER BY revision DESC LIMIT 1)"

// The requested lock state consists of exactly these three values. Writer
// context (authorization, replay and concurrency) is not part of that state.
export const accessValue = (numerator, denominator, groups, relockAt) => ({
    rate: { numerator, denominator },
    groups,
    relockAt,
})
const selectedCurrent = (mode) =>
    `FROM sessions s WHERE s.kind='normal' AND s.id=${currentId(mode)}${mode === 'primary' ? ' AND s.id=' + currentId(false) : ''}`
const targetIds =
    "COALESCE((SELECT json_group_array(entity_id) FROM (SELECT entity_id FROM session_targets WHERE session_id=s.id ORDER BY entity_id)),'[]') AS target_ids"
export function snapshot(query, mode = false) {
    return query(`SELECT s.*,${targetIds} ${selectedCurrent(mode)}`)
}
// Internal callers rely on the session identity and access fields, not the
// numeric compatibility revision or target catalog. Keep the same selector.
export function operationalSnapshot(query, mode = false) {
    return query(
        `SELECT s.id,s.ends_at,s.closed_at,s.rate_num,s.source_json ${selectedCurrent(mode)}`,
    )
}
// Guarded writes compare the actual session observed, including natural expiry.
const accessWritePrecondition = (row, now) =>
    JSON.stringify([
        row.id,
        row.closed_at === null && row.ends_at > now,
        row.ends_at,
        row.closed_at,
        row.rate_num,
        row.rate_den,
    ])
export async function readAccessWritePrecondition(
    db,
    now = NOW(),
    mode = false,
) {
    const row = await db
        .prepare(
            `SELECT s.id,s.ends_at,s.closed_at,s.rate_num,s.rate_den ${selectedCurrent(mode)}`,
        )
        .first()
    return row
        ? { result: 'ready', ifCurrent: accessWritePrecondition(row, now) }
        : { result: 'unavailable' }
}
// The verified mail bridge retains its existing API name and value.
export const readMailAccessPrecondition = readAccessWritePrecondition
// The policy projection does not select the legacy numeric revision. /locked
// still uses the previous compatibility validity check, isolated as a boolean.
export function policySnapshot(query, mode = false, compatibilityAt) {
    const gate =
        compatibilityAt === undefined
            ? ''
            : ', (CASE WHEN s.closed_at IS NULL AND s.ends_at<=? THEN s.revision+1 ELSE s.revision END BETWEEN 1 AND 9007199254740991) AS legacy_revision_valid'
    return query(
        `SELECT s.id,s.starts_at,s.ends_at,s.closed_at,s.wildcard,s.rate_num,${targetIds}${gate} ${selectedCurrent(mode)}`,
        ...(compatibilityAt === undefined ? [] : [compatibilityAt]),
    )
}
export async function readPolicy(db, now = NOW(), mode = false) {
    return projectPolicy(
        await policySnapshot((sql) => db.prepare(sql), mode).first(),
        now,
    )
}
export async function readState(db, now = NOW(), mode = false) {
    const left = await snapshot((sql) => db.prepare(sql), mode).first()
    return projectNormal(left, now)
}
export function projectPolicy(left, now) {
    if (!left) return null
    const open =
        left.closed_at === null && left.ends_at > now
            ? left.wildcard === 1
                ? ['*']
                : JSON.parse(left.target_ids)
            : []
    return {
        open,
        expiresAt: open.length ? left.ends_at : null,
        enteredAt: left.starts_at,
        sessionId: open.length ? left.id : null,
        reason: open.length ? 'user' : 'locked',
    }
}
export function projectNormal(left, now) {
    const policy = projectPolicy(left, now)
    if (!policy) return null
    const { open, ...rest } = policy
    const revision =
        !open.length && left.closed_at === null && left.ends_at <= now
            ? left.revision + 1
            : left.revision
    return { open, revision, ...rest }
}
// Legacy in-process fixture and compatibility adapter. No SQL or policy here.
export function setAccess(db, cmd, now = NOW(), shadow = false) {
    const { expectedRevision, requireSessionId, phoneOnly, accessSource } =
        cmd ?? {}
    if (expectedRevision === undefined)
        return Promise.resolve(status('invalid'))
    return writeAccessState(
        db,
        cmd && accessValue(cmd.rateNum, cmd.rateDen, cmd.groups, cmd.until),
        { expectedRevision, requireSessionId, phoneOnly, accessSource },
        now,
        shadow,
    )
}
export async function writeAccessState(
    db,
    value,
    context = {},
    now = NOW(),
    shadow = false,
) {
    const cmd = {
        ...context,
        until: value?.relockAt,
        groups: value?.groups,
        rateNum: value?.rate?.numerator,
        rateDen: value?.rate?.denominator,
    }
    if (
        !safe(cmd.until) ||
        !(
            cmd.expectedRevision === undefined ||
            safe(cmd.expectedRevision) ||
            cmd.expectedRevision === -1
        ) ||
        !safe(cmd.rateNum) ||
        !safe(cmd.rateDen) ||
        cmd.rateDen < 1 ||
        cmd.rateDen > 1e6 ||
        cmd.rateNum > 1e6 ||
        !Array.isArray(cmd.groups) ||
        cmd.groups.some(
            (item) =>
                typeof item !== 'string' ||
                (item !== '*' && !groupPattern.test(item)),
        )
    )
        return status('invalid')
    const query = (sql, ...args) => db.prepare(sql).bind(...args)
    // This context is installed only by authorized transport adapters and is not
    // in the state value itself. Disabled until the additive table is deployed.
    const op = cmd.operation
    if (
        op &&
        (!['mail', 'noon'].includes(op.origin) ||
            typeof op.id !== 'string' ||
            !/^[a-zA-Z0-9._:-]{1,128}$/.test(op.id))
    )
        return status('invalid')
    const fingerprint = op
        ? JSON.stringify(
              accessValue(
                  cmd.rateNum,
                  cmd.rateDen,
                  [...new Set(cmd.groups)].sort(),
                  cmd.until,
              ),
          )
        : null
    const replay = async () => {
        if (!op) return null
        const row = await query(
            `SELECT a.fingerprint,s.revision,s.ends_at FROM access_operations a JOIN sessions s ON s.id=a.session_id
       WHERE a.origin=? AND a.operation_id=?`,
            op.origin,
            op.id,
        ).first()
        if (!row) return null
        return row.fingerprint === fingerprint
            ? status('unchanged', {
                  replayed: true,
                  revision: row.revision,
                  endsAt: row.ends_at,
                  deltaSeconds: 0,
              })
            : status('conflict')
    }
    const priorReceipt = await replay()
    if (priorReceipt) return priorReceipt
    const old = await snapshot(query, shadow).first()
    if (!old) return status('not_initialized')
    if (cmd.requireSessionId !== undefined && cmd.requireSessionId !== old.id)
        return status('conflict')
    const guardByObservedSession = cmd.ifCurrent !== undefined
    if (
        guardByObservedSession &&
        cmd.ifCurrent !== accessWritePrecondition(old, now)
    )
        return status('conflict')
    const active = old.closed_at === null && old.ends_at > now
    const revision =
        !active && old.closed_at === null && old.ends_at <= now
            ? old.revision + 1
            : old.revision
    if (cmd.requireInactive === true && active)
        return status('conflict', { revision })
    const end = Math.max(now, cmd.until)
    const group = [...new Set(cmd.groups)].sort(),
        wildcard = end > now && group.includes('*')
    const wanted = new Set(group)
    const phoneOnly = cmd.phoneOnly === true
    if (
        phoneOnly &&
        (group.length !== 1 || group[0] !== 'android-phone' || active)
    )
        return status('conflict', { revision })
    const rows =
        end > now && !wildcard
            ? (
                  await query(
                      'SELECT id, kind, groups_json FROM entities ORDER BY id',
                  ).all()
              ).results
            : []
    const targets = rows
        .filter((item) =>
            phoneOnly
                ? item.kind === 'pkg'
                : wanted.has(item.id) ||
                  wanted.has(item.id.slice(item.id.indexOf(':') + 1)) ||
                  JSON.parse(item.groups_json).some((other) =>
                      wanted.has(other),
                  ),
        )
        .map((item) => item.id)
    if (end > now && !wildcard && !targets.length)
        return status('unknown_groups')
    const oldTargets = JSON.parse(old.target_ids)
    const sameRate =
        old.rate_num === cmd.rateNum && old.rate_den === cmd.rateDen
    if (
        (!active && end === now) ||
        (active &&
            old.ends_at === end &&
            sameRate &&
            (old.wildcard === 1) === wildcard &&
            JSON.stringify(oldTargets) === JSON.stringify(targets))
    )
        return status('unchanged', { revision })
    if (cmd.expectedRevision !== undefined && revision !== cmd.expectedRevision)
        return status('conflict', { revision })
    const { priorCost, upcoming, delta } = planSettlement(
        now,
        active
            ? {
                  end: old.ends_at,
                  numerator: old.rate_num,
                  denominator: old.rate_den,
              }
            : null,
        { end, numerator: cmd.rateNum, denominator: cmd.rateDen },
    )
    const id = crypto.randomUUID(),
        nextRev = Math.max(now, revision + 2)
    const observedGuard = guardByObservedSession
        ? ' AND EXISTS(SELECT 1 FROM sessions WHERE id=? AND ends_at=? AND closed_at IS ? AND rate_num=? AND rate_den=?)'
        : ''
    const guard = `${currentId(shadow)}=? AND (? >= 0 OR ? = 1 OR COALESCE((SELECT SUM(delta_seconds) FROM ledger),0) >= -?)${shadowGuard(shadow)}${observedGuard}${op ? ' AND NOT EXISTS(SELECT 1 FROM access_operations WHERE origin=? AND operation_id=?)' : ''}`
    const create = query(
        `INSERT INTO sessions(id,kind,revision,starts_at,ends_at,closed_at,rate_num,rate_den,wildcard,source_json)
     SELECT ?,'normal',?,?,?,?,?,?,?,? WHERE ${guard}`,
        id,
        nextRev,
        now,
        end,
        end === now ? now : null,
        cmd.rateNum,
        cmd.rateDen,
        wildcard ? 1 : 0,
        JSON.stringify({
            groups: group,
            previous: old.id,
            ...(cmd.accessSource ? { accessSource: cmd.accessSource } : {}),
        }),
        old.id,
        delta,
        cmd.allowNegative === true ? 1 : 0,
        delta,
        ...(strictShadow(shadow) ? [old.id] : []),
        ...(guardByObservedSession
            ? [old.id, old.ends_at, old.closed_at, old.rate_num, old.rate_den]
            : []),
        ...(op ? [op.origin, op.id] : []),
    )
    const close = query(
        'UPDATE sessions SET closed_at=? WHERE id=? AND closed_at IS NULL AND ends_at>? AND EXISTS(SELECT 1 FROM sessions WHERE id=?)',
        now,
        old.id,
        now,
        id,
    )
    const targetsStmt = query(
        `INSERT INTO session_targets(session_id,entity_id) SELECT ?,value FROM json_each(?) WHERE EXISTS(SELECT 1 FROM sessions WHERE id=?)`,
        id,
        JSON.stringify(targets),
        id,
    )
    const entryStmt = query(
        `INSERT INTO ledger(id,at_ms,delta_seconds,kind,evidence,source_json) SELECT ?,?,?,?,?,? WHERE ?!=0 AND EXISTS(SELECT 1 FROM sessions WHERE id=?)`,
        'access:' + id,
        now,
        delta,
        delta < 0 ? 'deduction' : 'refund',
        id,
        JSON.stringify({ session: id, priorCost, upcoming }),
        delta,
        id,
    )
    const receipt = op
        ? [
              query(
                  `INSERT INTO access_operations(origin,operation_id,fingerprint,session_id,applied_at,delta_seconds)
    SELECT ?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM sessions WHERE id=?)`,
                  op.origin,
                  op.id,
                  fingerprint,
                  id,
                  now,
                  delta,
                  id,
              ),
          ]
        : []
    const result = await db.batch([
        create,
        close,
        targetsStmt,
        entryStmt,
        ...(strictShadow(shadow)
            ? [advanceCurrentSession(query, old.id, id)]
            : shadow === 'mirror'
              ? [mirrorCurrentSession(query, id)]
              : []),
        ...receipt,
    ])
    if (result[0].meta.changes === 1)
        return status('applied', {
            revision: nextRev,
            deltaSeconds: delta,
            endsAt: end,
        })
    const concurrentReceipt = await replay()
    if (concurrentReceipt) return concurrentReceipt
    if (strictShadow(shadow) && !(await compareCurrentSession(db)).consistent)
        return status('conflict')
    const latest = await snapshot(query, shadow).first()
    if (
        guardByObservedSession &&
        (!latest || cmd.ifCurrent !== accessWritePrecondition(latest, now))
    )
        return status('conflict')
    return status(latest?.id === old.id ? 'insufficient' : 'conflict', {
        revision: projectNormal(latest, now)?.revision,
    })
}
