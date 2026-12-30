// The lock state: at most one open session, and what it opens.
import { and, eq, gt, isNull } from 'drizzle-orm'
import type { db as open } from './db.ts'
import { entities, ledger, sessionTargets, sessions } from './schema.ts'

type Db = ReturnType<typeof open>

export interface Open {
    id: string
    startsAt: number
    endsAt: number
    rateNum: number
    rateDen: number
    wildcard: boolean
    targets: string[]
}

export async function current(db: Db, now = Date.now()): Promise<Open | null> {
    const row = await db
        .select()
        .from(sessions)
        .where(and(isNull(sessions.closedAt), gt(sessions.endsAt, now)))
        .orderBy(sessions.endsAt)
        .limit(1)
        .get()
    if (!row) return null
    const targets = await db
        .select()
        .from(sessionTargets)
        .where(eq(sessionTargets.sessionId, row.id))
        .all()
    return {
        id: row.id,
        startsAt: row.startsAt,
        endsAt: row.endsAt,
        rateNum: row.rateNum,
        rateDen: row.rateDen,
        wildcard: row.wildcard === 1,
        targets: targets.map((target) => target.entityName),
    }
}

export async function balance(db: Db): Promise<number> {
    const rows = await db.select().from(ledger).all()
    return rows.reduce((sum, row) => sum + row.deltaSeconds, 0)
}

/** What a charge needs: the row it settles, not a whole open session. */
export type Settled = Pick<Open, 'id' | 'startsAt' | 'rateNum' | 'rateDen'>

/** Charge only the seconds a session was actually open. */
export async function charge(db: Db, session: Settled, now = Date.now()) {
    const seconds = Math.max(0, Math.floor((now - session.startsAt) / 1000))
    if (!seconds) return 0
    const cost = Math.floor((seconds * session.rateNum) / session.rateDen)
    if (!cost) return 0
    await db.insert(ledger).values({
        id: `session:${session.id}`,
        at: now,
        deltaSeconds: -cost,
        kind: 'withdraw',
        reason: `open ${seconds}s`,
    })
    return cost
}

export async function close(db: Db, session: Open, now = Date.now()) {
    await db
        .update(sessions)
        .set({ closedAt: now })
        .where(eq(sessions.id, session.id))
    return charge(db, session, now)
}

export async function catalog(db: Db) {
    return db.select().from(entities).all()
}
