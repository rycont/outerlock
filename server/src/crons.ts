// The three schedules: expiry relock every minute, noon release, daily decay.
import { and, eq, isNull, lt } from 'drizzle-orm'
import { db, type Env } from './db.ts'
import { ledger, sessions } from './schema.ts'
import { charge, close, current } from './state.ts'
import { send } from './fcm.ts'
import { sync } from './nextdns.ts'

export async function minute(env: Env, ctx: ExecutionContext) {
    const store = db(env)
    const now = Date.now()
    const expired = await store
        .select()
        .from(sessions)
        .where(and(isNull(sessions.closedAt), lt(sessions.endsAt, now)))
        .all()
    for (const row of expired) {
        // Settle the row that ran out, never whatever was open a moment after
        // it started: a session that came from the cutover must not be charged
        // a second time for time the old ledger already booked.
        await store
            .update(sessions)
            .set({ closedAt: row.endsAt })
            .where(eq(sessions.id, row.id))
        await charge(store, row, row.endsAt)
    }
    if (expired.length) {
        ctx.waitUntil(send(env, ctx))
        ctx.waitUntil(sync(env))
    }
}

/** 12:00 KST: everything opens for twenty minutes, then the minute cron closes it. */
export async function noon(env: Env, ctx: ExecutionContext) {
    const now = Date.now()
    const noonAt = Math.floor(now / 86_400_000) * 86_400_000 + 3 * 3_600_000
    const open = await current(db(env), now)
    if (open) await close(db(env), open, now)
    await db(env)
        .insert(sessions)
        .values({
            id: `noon:${noonAt}`,
            startsAt: now,
            endsAt: now + 20 * 60_000,
            closedAt: null,
            rateNum: 0,
            rateDen: 1,
            wildcard: 1,
        })
    ctx.waitUntil(send(env, ctx))
    ctx.waitUntil(sync(env))
}

/** 00:00 KST: the balance loses 10%, booked as one entry. */
export async function decay(env: Env) {
    const store = db(env)
    const rows = await store.select().from(ledger).all()
    const balance = rows.reduce((sum, row) => sum + row.deltaSeconds, 0)
    const loss = Math.floor(balance / 10)
    if (loss <= 0) return
    await store.insert(ledger).values({
        id: `decay:${new Date().toISOString().slice(0, 10)}`,
        at: Date.now(),
        deltaSeconds: -loss,
        kind: 'decay',
        reason: 'daily 10%',
    })
}
