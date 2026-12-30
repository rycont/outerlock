import {
    accessValue,
    readPolicy,
    writeAccessState,
    snapshot,
    policySnapshot,
    projectNormal,
    projectPolicy,
} from './authority.mjs'
import targetRules from '../policy/target-rules.json' with { type: 'json' }
async function catalogSnapshot(db, selected) {
    const prepareStatement = (sql) => db.prepare(sql)
    const [state, meta, inventory] = await db.batch([
        selected,
        prepareStatement(
            "SELECT source_json FROM sessions WHERE id='legacy-preservation'",
        ),
        prepareStatement(
            'SELECT id,kind,name,groups_json,rate_num,rate_den,source_json FROM entities ORDER BY rowid',
        ),
    ])
    return { row: state.results[0], meta, inventory }
}
function withCatalog(manifest, meta, inventory) {
    const rows = inventory.results
    const blocklist = JSON.parse(meta.results[0].source_json).blocklist
    return {
        m: manifest,
        rows,
        list: {
            ...blocklist,
            entries: rows.map((row) => JSON.parse(row.source_json)),
        },
    }
}
export async function readAuthoritySnapshot(
    db,
    now = Date.now(),
    includeCatalog = false,
    mode = false,
) {
    const prepareStatement = (sql) => db.prepare(sql)
    const selected = snapshot(prepareStatement, mode)
    const snapshotResult = includeCatalog
        ? await catalogSnapshot(db, selected)
        : { row: (await db.batch([selected]))[0].results[0] }
    const base = projectNormal(snapshotResult.row, now)
    if (!base) throw new Error('authority is not initialized')
    const manifest = { ...base, schema: 1 }
    return includeCatalog
        ? withCatalog(manifest, snapshotResult.meta, snapshotResult.inventory)
        : { m: manifest }
}
export async function readLockedPolicySnapshot(
    db,
    now = Date.now(),
    mode = false,
) {
    const prepareStatement = (sql, ...args) => db.prepare(sql).bind(...args)
    const snapshotResult = await catalogSnapshot(
        db,
        policySnapshot(prepareStatement, mode, now),
    )
    const base = projectPolicy(snapshotResult.row, now)
    if (!base) throw new Error('authority is not initialized')
    return {
        ...withCatalog(
            { ...base, schema: 1 },
            snapshotResult.meta,
            snapshotResult.inventory,
        ),
        legacyRevisionValid: snapshotResult.row.legacy_revision_valid === 1,
    }
}
export async function syncProjection(db, now = Date.now(), mode = false) {
    return (await readAuthoritySnapshot(db, now, false, mode)).m
}
export async function syncPolicyProjection(db, now = Date.now(), mode = false) {
    const policy = await readPolicy(db, now, mode)
    if (!policy) throw new Error('authority is not initialized')
    return policy
}
export async function publishableDeadline(db, now = Date.now(), mode = false) {
    const policy = await readPolicy(db, now, mode)
    return Number.isSafeInteger(policy?.expiresAt) && policy.expiresAt > now
        ? policy.expiresAt
        : Infinity
}
export async function mailSet(
    db,
    cmd,
    now = Date.now(),
    shadow = false,
    journal = false,
) {
    const observed = cmd?.ifCurrent !== undefined
    if (
        observed &&
        (typeof cmd.ifCurrent !== 'string' ||
            cmd.ifCurrent.length < 1 ||
            cmd.ifCurrent.length > 512 ||
            cmd.absoluteUpdate ||
            cmd.expectedRevision !== undefined)
    )
        return { result: 'invalid' }
    if (
        !cmd ||
        !Number.isSafeInteger(cmd.receiveTime) ||
        !Number.isSafeInteger(cmd.until) ||
        (!observed &&
            !cmd.absoluteUpdate &&
            !Number.isSafeInteger(cmd.expectedRevision)) ||
        cmd.receiveTime > now ||
        now - cmd.receiveTime > 300000
    )
        return { result: 'stale' }
    if (cmd.until <= now && !cmd.explicitLock) return { result: 'stale' }
    if (journal && !/^[a-f0-9]{64}$/.test(cmd.id ?? ''))
        return { result: 'invalid' }
    const requested = cmd.groups ?? ['*']
    const phoneOnly = requested.length === 1 && requested[0] === 'android-phone'
    const singletonRate =
        requested.length === 1 &&
        Object.hasOwn(targetRules.mailSingletonRates, requested[0])
            ? targetRules.mailSingletonRates[requested[0]]
            : null
    return writeAccessState(
        db,
        accessValue(
            singletonRate?.numerator ?? cmd.rateNum ?? 1,
            singletonRate?.denominator ?? cmd.rateDen ?? 1,
            requested,
            cmd.until,
        ),
        {
            expectedRevision: cmd.absoluteUpdate
                ? undefined
                : cmd.expectedRevision,
            ...(observed ? { ifCurrent: cmd.ifCurrent } : {}),
            phoneOnly,
            operation: journal ? { origin: 'mail', id: cmd.id } : undefined,
        },
        now,
        shadow,
    )
}
export async function ledgerSummary(db) {
    const ledgerResults = await db.batch([
        db.prepare(
            'SELECT COALESCE(SUM(delta_seconds),0) AS balance,COUNT(*) AS count FROM ledger',
        ),
        db.prepare(
            'SELECT * FROM (SELECT ledger.*, SUM(delta_seconds) OVER (ORDER BY seq ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) AS running_balance FROM ledger) ORDER BY seq DESC LIMIT 30',
        ),
    ])
    return {
        balance_seconds: ledgerResults[0].results[0].balance,
        count: ledgerResults[0].results[0].count,
        entries: ledgerResults[1].results.map((ledgerRow) => {
            const prior = JSON.parse(ledgerRow.source_json)
            return {
                ...(prior.recorded_at
                    ? prior
                    : {
                          id: ledgerRow.id,
                          kind: ledgerRow.kind,
                          delta_seconds: ledgerRow.delta_seconds,
                          seconds: Math.abs(ledgerRow.delta_seconds),
                          reason: ledgerRow.evidence,
                          recorded_at: new Date(ledgerRow.at_ms).toISOString(),
                          seq: ledgerRow.seq,
                      }),
                balance_after_seconds: ledgerRow.running_balance,
            }
        }),
    }
}
