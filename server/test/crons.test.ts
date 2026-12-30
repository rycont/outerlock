import { beforeAll, describe, expect, it } from 'vitest'
import { decay, minute, noon } from '../src/crons.ts'
import { d1 } from './d1.ts'

let env: any
let database: import('node:sqlite').DatabaseSync
const ctx = { waitUntil: () => {} } as any

const rows = (sql: string) => database.prepare(sql).all() as any[]

beforeAll(() => {
    const made = d1()
    database = made.database
    env = { AUTHORITY: made.db }
    database.exec(`
CREATE TABLE entities (name TEXT PRIMARY KEY, kind TEXT NOT NULL, groups TEXT NOT NULL) STRICT;
CREATE TABLE sessions (id TEXT PRIMARY KEY, starts_at INTEGER NOT NULL, ends_at INTEGER NOT NULL,
 closed_at INTEGER, rate_num INTEGER NOT NULL, rate_den INTEGER NOT NULL, wildcard INTEGER NOT NULL) STRICT;
CREATE TABLE session_targets (session_id TEXT NOT NULL, entity_name TEXT NOT NULL, PRIMARY KEY(session_id, entity_name)) STRICT;
CREATE TABLE ledger (id TEXT PRIMARY KEY, at INTEGER NOT NULL, delta_seconds INTEGER NOT NULL,
 kind TEXT NOT NULL, reason TEXT NOT NULL) STRICT;
CREATE TABLE devices (id TEXT PRIMARY KEY, platform TEXT NOT NULL, token TEXT NOT NULL, updated_at INTEGER NOT NULL) STRICT;
CREATE TABLE feature_state (name TEXT PRIMARY KEY, enabled INTEGER NOT NULL, updated_at INTEGER NOT NULL) STRICT;
INSERT INTO entities VALUES ('x.com','dns','[]');
`)
})

describe('the schedules', () => {
    it('closes what ran out and charges the time it was open', async () => {
        const now = Date.now()
        database
            .prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?,?)')
            .run('ran-out', now - 120_000, now - 1_000, null, 1, 1, 1)
        await minute(env, ctx)
        const closed = rows("SELECT closed_at FROM sessions WHERE id='ran-out'")
        expect(closed[0].closed_at).toBe(now - 1_000)
        const ledger = rows('SELECT delta_seconds FROM ledger')
        expect(ledger.length).toBe(1)
        expect(ledger[0].delta_seconds).toBe(-119)
    })

    it('leaves an open session alone', async () => {
        const now = Date.now()
        database
            .prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?,?)')
            .run('still-open', now, now + 600_000, null, 1, 1, 1)
        await minute(env, ctx)
        expect(rows("SELECT closed_at FROM sessions WHERE id='still-open'")[0].closed_at).toBeNull()
    })

    it('releases at noon until twenty past', async () => {
        await noon(env, ctx)
        const open = rows("SELECT starts_at, ends_at, rate_num FROM sessions WHERE id LIKE 'noon:%'")
        expect(open.length).toBe(1)
        expect(open[0].ends_at - open[0].starts_at).toBe(20 * 60_000)
        expect(open[0].rate_num).toBe(0)
        // The minute cron closes the noon window as soon as it runs out.
        const before = rows('SELECT count(*) AS n FROM sessions WHERE closed_at IS NULL')[0].n
        expect(before).toBeGreaterThan(0)
    })

    it('takes a tenth of the balance at midnight', async () => {
        database.exec("DELETE FROM ledger")
        database.prepare('INSERT INTO ledger VALUES (?,?,?,?,?)').run('seed', Date.now(), 1000, 'deposit', 'seed')
        await decay(env)
        const entries = rows('SELECT id, delta_seconds, kind FROM ledger ORDER BY id')
        expect(entries.some((row) => row.kind === 'decay' && row.delta_seconds === -100)).toBe(true)
    })

    it('does not decay a balance that is already gone', async () => {
        database.exec('DELETE FROM ledger')
        database.prepare('INSERT INTO ledger VALUES (?,?,?,?,?)').run('spent', Date.now(), -5, 'withdraw', 'spent')
        await decay(env)
        expect(rows('SELECT count(*) AS n FROM ledger')[0].n).toBe(1)
    })
})
