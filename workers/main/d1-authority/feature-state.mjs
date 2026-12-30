// Feature flags are D1 rows: the feature name is the key and the row itself is
// the state. The relay's storage copy of social mode is seeded here on first
// read so the live ON value survives the move without a manual step.
export const SOCIAL_MODE = 'social-mode'
const NAMES = new Set([SOCIAL_MODE])

export const knownFeature = (name) => NAMES.has(name)

function rowToFeature(row) {
    if (!row) return null
    return {
        name: row.name,
        enabled: row.enabled === 1,
        updatedAt: row.updated_at,
        updatedBy: row.updated_by,
        source: JSON.parse(row.source_json),
    }
}

export async function readFeature(db, name) {
    const row = await db
        .prepare(
            'SELECT name,enabled,updated_at,updated_by,source_json FROM feature_state WHERE name=?',
        )
        .bind(name)
        .first()
    return rowToFeature(row)
}

export async function writeFeature(
    db,
    name,
    enabled,
    { updatedBy = 'session', source = {}, now = Date.now() } = {},
) {
    await db
        .prepare(
            `INSERT INTO feature_state(name,enabled,updated_at,updated_by,source_json) VALUES(?,?,?,?,?)
             ON CONFLICT(name) DO UPDATE SET enabled=excluded.enabled,updated_at=excluded.updated_at,
             updated_by=excluded.updated_by,source_json=excluded.source_json`,
        )
        .bind(name, enabled ? 1 : 0, now, updatedBy, JSON.stringify(source))
        .run()
    return { name, enabled, updatedAt: now, updatedBy }
}

// Copies the relay's stored record into D1 once. An existing row always wins:
// re-running the seed never overwrites a newer owner or mail decision.
export async function seedFeature(db, name, record, now = Date.now()) {
    const enabled = record?.enabled === true
    await db
        .prepare(
            `INSERT INTO feature_state(name,enabled,updated_at,updated_by,source_json)
             VALUES(?,?,?,'seed',?) ON CONFLICT(name) DO NOTHING`,
        )
        .bind(
            name,
            enabled ? 1 : 0,
            Number.isSafeInteger(record?.receiveTime)
                ? record.receiveTime
                : now,
            JSON.stringify({
                id: record?.id ?? null,
                receiveTime: record?.receiveTime ?? null,
                armedAt: record?.armedAt ?? null,
            }),
        )
        .run()
}

// The mail path keeps its receipt ordering: a duplicate or an older command
// must not move the flag, and the same command replayed returns unchanged.
export async function setFeatureFromMail(db, name, cmd, now = Date.now()) {
    const { enabled, receiveTime, id } = cmd ?? {}
    if (
        typeof enabled !== 'boolean' ||
        !Number.isSafeInteger(receiveTime) ||
        now - receiveTime > 300000 ||
        receiveTime - now > 60000 ||
        !/^[a-f0-9]{64}$/.test(id ?? '')
    )
        return { result: 'invalid' }
    const current = await readFeature(db, name)
    if (current?.source?.id === id)
        return { result: 'unchanged', enabled: current.enabled }
    if (
        current &&
        (receiveTime <= current.source.receiveTime ||
            receiveTime <= (current.source.disabledAt ?? 0))
    )
        return { result: 'stale' }
    await writeFeature(db, name, enabled, {
        updatedBy: 'mail',
        source: {
            id,
            receiveTime,
            armedAt: enabled
                ? current?.enabled
                    ? (current.source.armedAt ?? current.source.receiveTime)
                    : now
                : null,
        },
        now,
    })
    return {
        result: current?.enabled === enabled ? 'unchanged' : 'applied',
        enabled,
    }
}
