// The three schedules: expiry relock every minute, noon release, daily decay.
import { and, eq, gt, isNull } from 'drizzle-orm'
import { db, type Env } from './db.ts'
import { ledger, sessions } from './schema.ts'
import { current, close } from './state.ts'
import { notify } from './push.ts'
import { sync } from './nextdns.ts'

export async function minute(env: Env, ctx: ExecutionContext) {
    const store = db(env)
    const now = Date.now()
    const expired = await store
        .select()
        .from(sessions)
        .where(and(isNull(sessions.closedAt), gt(now, sessions.endsAt)))
        .all()
    for (const row of expired) {
        const open = await current(store, row.startsAt + 1)
        if (open) await close(store, open, row.endsAt)
    }
    if (expired.length) {
        ctx.waitUntil(notify(env, ctx))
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
            // Twenty minutes from the run, not from the day boundary: a retry
            // or a manual invoke after 12:20 would otherwise open nothing.
            endsAt: now + 20 * 60_000,
            closedAt: null,
            rateNum: 0,
            rateDen: 1,
            wildcard: 1,
        })
    ctx.waitUntil(notify(env, ctx))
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
