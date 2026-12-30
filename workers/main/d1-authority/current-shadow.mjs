// Compare both selectors in one D1 read. The old selector is compatibility
// evidence only; the future writer will only use the current session pointer.
export async function compareCurrentSession(db) {
    const row = await db
        .prepare(`SELECT
    (SELECT s.id FROM sessions s JOIN access_current c ON c.session_id=s.id
      WHERE c.singleton=1 AND s.kind='normal') AS pointer,
    (SELECT id FROM sessions WHERE kind='normal' ORDER BY revision DESC LIMIT 1) AS legacy`)
        .first()
    return {
        pointer: row?.pointer ?? null,
        legacy: row?.legacy ?? null,
        consistent:
            typeof row?.pointer === 'string' && row.pointer === row.legacy,
    }
}
export async function requireCurrentSessionParity(db) {
    const evidence = await compareCurrentSession(db)
    if (!evidence.consistent)
        throw new Error('D1 current session shadow unavailable or inconsistent')
}

// D1 counts trigger side-effects in statement metadata. Keep this explicit and
// within the same batch as a successful new session, targets and ledger delta.
export const strictShadow = (mode) => mode === true || mode === 'primary'
export const sessionMode = (env) => {
    const flag = env.ACCESS_CURRENT_SHADOW_CHECK
    return flag === 'primary' || flag === 'mirror' ? flag : flag === '1'
}
export const shadowGuard = (mode) =>
    strictShadow(mode)
        ? ' AND (SELECT session_id FROM access_current WHERE singleton=1)=?'
        : ''
export function advanceCurrentSession(query, prior, next) {
    return query(
        `UPDATE access_current SET session_id=? WHERE singleton=1 AND session_id=?
   AND EXISTS(SELECT 1 FROM sessions WHERE id=? AND kind='normal')`,
        next,
        prior,
        next,
    )
}

// Mixed-version rollout: the legacy selector is still authoritative. Only
// update the pointer when the row created by this transaction is current.
// A stale seed or pre-bridge write cannot reject the user's operation.
export function mirrorCurrentSession(query, next) {
    return query(
        `INSERT INTO access_current(singleton,session_id)
   SELECT 1,id FROM sessions WHERE id=? AND kind='normal'
     AND id=(SELECT id FROM sessions WHERE kind='normal' ORDER BY revision DESC LIMIT 1)
   ON CONFLICT(singleton) DO UPDATE SET session_id=excluded.session_id`,
        next,
    )
}
