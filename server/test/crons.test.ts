import { readFileSync } from 'node:fs'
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
    env = { DB: made.db }
    database.exec(`
CREATE TABLE entities (name TEXT PRIMARY KEY, kind TEXT NOT NULL, groups TEXT NOT NULL) STRICT;
CREATE TABLE sessions (id TEXT PRIMARY KEY, starts_at INTEGER NOT NULL, ends_at INTEGER NOT NULL,
 closed_at INTEGER, rate REAL NOT NULL, wildcard INTEGER NOT NULL) STRICT;
CREATE TABLE session_targets (session_id TEXT NOT NULL, entity_name TEXT NOT NULL, PRIMARY KEY(session_id, entity_name)) STRICT;
CREATE TABLE ledger (id TEXT PRIMARY KEY, at INTEGER NOT NULL, delta_seconds INTEGER NOT NULL,
 kind TEXT NOT NULL, reason TEXT NOT NULL, operation TEXT UNIQUE) STRICT;
CREATE TABLE devices (id TEXT PRIMARY KEY, platform TEXT NOT NULL, token TEXT NOT NULL, secret TEXT, updated_at INTEGER NOT NULL) STRICT;
CREATE TABLE feature_state (name TEXT PRIMARY KEY, enabled INTEGER NOT NULL, updated_at INTEGER NOT NULL) STRICT;
INSERT INTO entities VALUES ('x.com','dns','[]');
`)
})

describe('the schedules', () => {
    it('closes what ran out and charges the time it was open', async () => {
        const now = Date.now()
        database
            .prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?)')
            .run('ran-out', now - 120_000, now - 1_000, null, 1, 1)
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
            .prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?)')
            .run('still-open', now, now + 600_000, null, 1, 1)
        await minute(env, ctx)
        expect(rows("SELECT closed_at FROM sessions WHERE id='still-open'")[0].closed_at).toBeNull()
    })

    it('releases at noon until twenty past', async () => {
        await noon(env, ctx)
        const open = rows("SELECT starts_at, ends_at, rate FROM sessions WHERE id LIKE 'noon:%'")
        expect(open.length).toBe(1)
        expect(open[0].ends_at - open[0].starts_at).toBe(20 * 60_000)
        expect(open[0].rate).toBe(0)
        // The minute cron closes the noon window as soon as it runs out.
        const before = rows('SELECT count(*) AS n FROM sessions WHERE closed_at IS NULL')[0].n
        expect(before).toBeGreaterThan(0)
    })

    it('takes a tenth of the balance at midnight', async () => {
        database.exec("DELETE FROM ledger")
        database.prepare('INSERT INTO ledger (id, at, delta_seconds, kind, reason) VALUES (?,?,?,?,?)').run('seed', Date.now(), 1000, 'deposit', 'seed')
        await decay(env)
        const entries = rows('SELECT id, delta_seconds, kind FROM ledger ORDER BY id')
        expect(entries.some((row) => row.kind === 'decay' && row.delta_seconds === -100)).toBe(true)
    })

    it('does not decay a balance that is already gone', async () => {
        database.exec('DELETE FROM ledger')
        database.prepare('INSERT INTO ledger (id, at, delta_seconds, kind, reason) VALUES (?,?,?,?,?)').run('spent', Date.now(), -5, 'withdraw', 'spent')
        await decay(env)
        expect(rows('SELECT count(*) AS n FROM ledger')[0].n).toBe(1)
    })
})

// The old shape, as the live database has it, with one session the old server
// let run out: closed_at NULL there, the money already booked as access: rows.
const LEGACY = `
CREATE TABLE entities (id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL,
 groups_json TEXT NOT NULL, rate_num INTEGER NOT NULL DEFAULT 1, rate_den INTEGER NOT NULL DEFAULT 1,
 source_json TEXT NOT NULL) STRICT;
CREATE TABLE sessions (id TEXT PRIMARY KEY, kind TEXT NOT NULL, revision INTEGER NOT NULL UNIQUE,
 starts_at INTEGER NOT NULL, ends_at INTEGER NOT NULL, closed_at INTEGER,
 rate_num INTEGER NOT NULL, rate_den INTEGER NOT NULL, wildcard INTEGER NOT NULL, source_json TEXT NOT NULL) STRICT;
CREATE TABLE session_targets (session_id TEXT NOT NULL, entity_id TEXT NOT NULL, PRIMARY KEY(session_id,entity_id)) STRICT;
CREATE TABLE ledger (seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, at_ms INTEGER NOT NULL,
 delta_seconds INTEGER NOT NULL, kind TEXT NOT NULL, evidence TEXT NOT NULL, source_json TEXT NOT NULL) STRICT;
CREATE TABLE devices (id TEXT PRIMARY KEY, platform TEXT NOT NULL, token TEXT NOT NULL,
 created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL) STRICT;
CREATE TABLE feature_state (name TEXT PRIMARY KEY, enabled INTEGER NOT NULL, updated_at INTEGER NOT NULL,
 updated_by TEXT NOT NULL, source_json TEXT NOT NULL) STRICT;
`

const migration = (path: string) =>
    readFileSync(`${import.meta.dirname}/../migrations/${path}`, 'utf8')

describe('the sweep after a cutover', () => {
    it('does not charge a session the old ledger already settled', async () => {
        const made = d1()
        const legacy = made.database
        const ran = Date.now() - 3_600_000
        legacy.exec(LEGACY)
        legacy.exec(`
INSERT INTO sessions VALUES ('ran-out','normal',7,${ran},${ran + 600_000},NULL,1,1,1,'{}');
INSERT INTO ledger VALUES (1,'access:ran-out',${ran},-600,'deduction','ran-out','{}');
INSERT INTO ledger VALUES (2,'access:ran-out:refund',${ran + 300_000},300,'refund','ran-out','{}');
`)
        legacy.exec(migration('cutover/1-rename.sql'))
        legacy.exec(migration('0000_schema.sql'))
        legacy.exec(migration('cutover/2-copy.sql'))
        // The deploy applies every later migration too, so the rate is one number.
        legacy.exec(migration('0003_rate_number.sql'))

        const read = (sql: string) => legacy.prepare(sql).all() as any[]

        // It arrives settled, so it is not open and not waiting to be charged.
        expect(read("SELECT closed_at FROM sessions WHERE id='ran-out'")[0]).toEqual({
            closed_at: ran + 600_000,
        })
        const before = read('SELECT count(*) AS n, sum(delta_seconds) AS s FROM ledger')[0]

        await minute({ DB: made.db } as any, ctx)

        expect(read('SELECT count(*) AS n, sum(delta_seconds) AS s FROM ledger')[0]).toEqual(before)
        expect(read("SELECT count(*) AS n FROM ledger WHERE id LIKE 'session:%'")[0].n).toBe(0)
        expect(read("SELECT closed_at FROM sessions WHERE id='ran-out'")[0].closed_at).toBe(ran + 600_000)
    })
})
