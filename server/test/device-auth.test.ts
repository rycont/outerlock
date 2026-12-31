import { call } from '@orpc/server'
import { beforeAll, describe, expect, it } from 'vitest'
import { router } from '../src/api.ts'
import { d1 } from './d1.ts'

let database: import('node:sqlite').DatabaseSync
let env: any
const SECRET = 'device-secret-fixture'

const context = (
    headers: Record<string, string> = {},
    mail = false,
) => ({
    env,
    ctx: { waitUntil: () => {}, passThroughOnException: () => {} } as any,
    request: new Request('https://outerlock.rycont.workers.dev/locked', {
        headers,
    }),
    mail,
})

beforeAll(() => {
    const made = d1()
    database = made.database
    // No grace here: these tests are about the gate itself.
    env = {
        DB: made.db,
        PASSKEY_ORIGIN: 'https://outerlock.rycont.workers.dev',
        LOCKED_GRACE_UNTIL: '0',
    }
    database.exec(`
CREATE TABLE entities (name TEXT PRIMARY KEY, kind TEXT NOT NULL, groups TEXT NOT NULL) STRICT;
CREATE TABLE sessions (id TEXT PRIMARY KEY, starts_at INTEGER NOT NULL, ends_at INTEGER NOT NULL,
 closed_at INTEGER, rate_num INTEGER NOT NULL, rate_den INTEGER NOT NULL, wildcard INTEGER NOT NULL) STRICT;
CREATE TABLE session_targets (session_id TEXT NOT NULL, entity_name TEXT NOT NULL, PRIMARY KEY(session_id, entity_name)) STRICT;
CREATE TABLE ledger (id TEXT PRIMARY KEY, at INTEGER NOT NULL, delta_seconds INTEGER NOT NULL,
 kind TEXT NOT NULL, reason TEXT NOT NULL, operation TEXT UNIQUE) STRICT;
CREATE TABLE devices (id TEXT PRIMARY KEY, platform TEXT NOT NULL, token TEXT NOT NULL,
 secret TEXT, updated_at INTEGER NOT NULL) STRICT;
CREATE TABLE feature_state (name TEXT PRIMARY KEY, enabled INTEGER NOT NULL, updated_at INTEGER NOT NULL) STRICT;
INSERT INTO ledger (id, at, delta_seconds, kind, reason) VALUES ('fund', 0, 3600, 'deposit', 'fixture');
INSERT INTO feature_state VALUES ('social-mode', 1, 0);
INSERT INTO devices VALUES ('dev_1','android','fcm-fixture-token-0001','${SECRET}',0);
INSERT INTO entities VALUES ('com.android.vending','android','["phone"]');
INSERT INTO entities VALUES ('x.com','dns','[]');
INSERT INTO entities VALUES ('vp','cli','[]');
`)
})

describe('reading the lock list', () => {
    it('refuses a reader with no device secret', async () => {
        await expect(
            call(router.locked, undefined, { context: context() }),
        ).rejects.toThrow()
    })

    it('answers a reader that carries its own secret', async () => {
        const rows = await call(router.locked, undefined, {
            context: context({ 'x-outerlock-device': SECRET }),
        })
        expect(rows.map((row: any) => row.name).sort()).toEqual([
            'com.android.vending',
            'vp',
            'x.com',
        ])
    })

    it('refuses a wrong secret', async () => {
        await expect(
            call(router.locked, undefined, {
                context: context({ 'x-outerlock-device': 'not-it' }),
            }),
        ).rejects.toThrow()
    })
})

describe('a partial unlock', () => {
    it('opens only the named entries and writes the targets', async () => {
        await call(
            router.unlockSet,
            { until: Date.now() + 60_000, targets: ['x.com'] },
            { context: context({}, true) },
        )
        const open = database
            .prepare('SELECT wildcard FROM sessions')
            .all() as { wildcard: number }[]
        expect(open.at(-1)?.wildcard).toBe(0)
        const targets = database
            .prepare('SELECT entity_name FROM session_targets')
            .all() as { entity_name: string }[]
        expect(targets.map((row) => row.entity_name)).toEqual(['x.com'])
        const rows = await call(router.locked, undefined, {
            context: context({ 'x-outerlock-device': SECRET }),
        })
        expect(rows.map((row: any) => row.name).sort()).toEqual([
            'com.android.vending',
            'vp',
        ])
    })

    it('prices an unlock at the emergency rate while the social mode is off', async () => {
        database.exec("UPDATE feature_state SET enabled = 0 WHERE name = 'social-mode'")
        // No stated price, so the mode prices it: 2x while the mode is off.
        const reply = await call(
            router.unlockSet,
            { until: Date.now() + 60_000 },
            { context: context({}, true) },
        )
        expect(reply.locked).toBe(false)
        const booked = database
            .prepare('SELECT rate_num, rate_den FROM sessions WHERE closed_at IS NULL')
            .get() as any
        expect([booked.rate_num, booked.rate_den]).toEqual([2, 1])
    })

    it('refuses a stated ordinary price while the social mode is off', async () => {
        database.exec("UPDATE feature_state SET enabled = 0 WHERE name = 'social-mode'")
        await expect(
            call(
                router.unlockSet,
                { until: Date.now() + 60_000, rate: { num: 1, den: 1 } },
                { context: context({}, true) },
            ),
        ).rejects.toThrow()
    })

    it('still opens for an emergency unlock while the mode is off', async () => {
        database.exec("UPDATE feature_state SET enabled = 0 WHERE name = 'social-mode'")
        const reply = await call(
            router.unlockSet,
            { until: Date.now() + 60_000, rate: { num: 2, den: 1 } },
            { context: context({}, true) },
        )
        expect(reply.locked).toBe(false)
    })

    it('refuses a target the catalog does not have', async () => {
        await expect(
            call(
                router.unlockSet,
                { until: Date.now() + 60_000, targets: ['nope.example'] },
                { context: context({}, true) },
            ),
        ).rejects.toThrow()
    })
})
