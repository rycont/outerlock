// Push registrations: one row per FCM token. Re-registering the same token
// updates the row instead of adding another delivery target.
export async function registerDevice(
    db,
    { platform, fcmToken },
    now = Date.now(),
) {
    if (platform !== 'android' && platform !== 'linux')
        return { status: 400, error: 'invalid_request' }
    if (typeof fcmToken !== 'string' || !/^[\w:.-]{16,4096}$/.test(fcmToken))
        return { status: 400, error: 'invalid_request' }
    if (!db) return { status: 503, error: 'unavailable' }
    const row = await db
        .prepare(
            `INSERT INTO devices(id,platform,token,created_at,updated_at,last_seen_at)
             VALUES(?,?,?,?,?,?)
             ON CONFLICT(token) DO UPDATE SET platform=excluded.platform,
             updated_at=excluded.updated_at,last_seen_at=excluded.last_seen_at
             RETURNING id`,
        )
        .bind(`dev_${crypto.randomUUID()}`, platform, fcmToken, now, now, now)
        .first()
    return { status: 200, registered: true, id: row.id }
}

export async function unregisterDevice(db, id) {
    if (!db) return { status: 503, error: 'unavailable' }
    const result = await db
        .prepare('DELETE FROM devices WHERE id=?')
        .bind(id)
        .run()
    return { status: 200, removed: (result.meta?.changes ?? 0) > 0 }
}
