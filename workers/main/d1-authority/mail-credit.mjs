// Only called internally by the authenticated mail Worker binding.
export async function creditFromMail(db, command, now = Date.now()) {
    const { operationId, seconds, reason, receiveTime } = command ?? {}
    if (
        !Number.isSafeInteger(receiveTime) ||
        receiveTime > now ||
        now - receiveTime > 300_000
    )
        return { result: 'stale' }
    if (
        typeof operationId !== 'string' ||
        !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/.test(operationId) ||
        !Number.isSafeInteger(seconds) ||
        seconds <= 0 ||
        typeof reason !== 'string' ||
        reason.length > 500 ||
        !reason.trim() ||
        /[\x00-\x1f\x7f]/.test(reason)
    )
        return { result: 'invalid' }
    if (!db) return { result: 'unavailable' }
    const id = `mail-credit:${operationId}`
    const evidence = reason.trim()
    const source = JSON.stringify({ source: 'mail', operationId })
    const statement = db
        .prepare(`INSERT INTO ledger (id,at_ms,delta_seconds,kind,evidence,source_json)
    SELECT ?,?,?,'deposit',?,? WHERE (SELECT COALESCE(SUM(delta_seconds),0) FROM ledger) <= ?
    ON CONFLICT(id) DO NOTHING RETURNING seq`)
        .bind(
            id,
            now,
            seconds,
            evidence,
            source,
            Number.MAX_SAFE_INTEGER - seconds,
        )
    const read = db
        .prepare(
            'SELECT seq,delta_seconds,kind,evidence,source_json FROM ledger WHERE id=?',
        )
        .bind(id)
    const [write, lookup] = await db.batch([statement, read])
    const saved = lookup.results[0]
    if (!saved) return { result: 'invalid_balance' }
    if (
        saved.kind !== 'deposit' ||
        saved.delta_seconds !== seconds ||
        saved.evidence !== evidence ||
        saved.source_json !== source
    )
        return { result: 'conflict' }
    return {
        result: write.results.length ? 'credited' : 'already_credited',
        operationId,
        seconds,
        seq: saved.seq,
    }
}
