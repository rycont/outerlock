// The owner's own ledger append. Same table, same idempotency rule as the mail
// credit path: the operation id is the receipt, and a replayed command returns
// the stored row instead of writing a second one. A withdrawal never takes the
// balance below zero; only the emergency unlock may do that.
const OPERATION = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/

export async function appendOwnerBalance(db, cmd, now = Date.now()) {
    const { operationId, deltaSeconds, reason } = cmd ?? {}
    if (
        !OPERATION.test(operationId ?? '') ||
        !Number.isSafeInteger(deltaSeconds) ||
        deltaSeconds === 0 ||
        Math.abs(deltaSeconds) > 525600 * 60 ||
        typeof reason !== 'string' ||
        !reason.trim() ||
        reason.length > 500 ||
        /[\x00-\x1f\x7f]/.test(reason)
    )
        return { status: 400, error: 'invalid_request' }
    if (!db) return { status: 503, error: 'unavailable' }
    const id = `owner-balance:${operationId}`
    const kind = deltaSeconds > 0 ? 'deposit' : 'withdraw'
    const evidence = reason.trim()
    const source = JSON.stringify({ source: 'owner', operationId })
    const write = db
        .prepare(
            `INSERT INTO ledger (id,at_ms,delta_seconds,kind,evidence,source_json)
             SELECT ?,?,?,?,?,?
             WHERE (SELECT COALESCE(SUM(delta_seconds),0) FROM ledger) + ? >= 0
             ON CONFLICT(id) DO NOTHING RETURNING seq`,
        )
        .bind(id, now, deltaSeconds, kind, evidence, source, deltaSeconds)
    const lookup = db
        .prepare(
            'SELECT seq,delta_seconds,kind,evidence FROM ledger WHERE id=?',
        )
        .bind(id)
    const balance = db.prepare(
        'SELECT COALESCE(SUM(delta_seconds),0) AS n FROM ledger',
    )
    const [written, saved, total] = await db.batch([write, lookup, balance])
    const row = saved.results[0]
    if (!row) return { status: 409, error: 'insufficient' }
    if (
        row.delta_seconds !== deltaSeconds ||
        row.kind !== kind ||
        row.evidence !== evidence
    )
        return { status: 409, error: 'replay_mismatch' }
    return {
        status: 200,
        balanceSeconds: total.results[0].n,
        applied: written.results.length > 0,
        seq: row.seq,
    }
}
