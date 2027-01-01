import { call } from '@orpc/server'
import { beforeAll, describe, expect, it } from 'vitest'
import { router } from '../src/api.ts'
import { d1 } from './d1.ts'

let database: import('node:sqlite').DatabaseSync
let env: any

const context = () => ({
    env,
    ctx: { waitUntil: () => {}, passThroughOnException: () => {} } as any,
    request: new Request('https://outerlock.rycont.workers.dev/unlock'),
    mail: true,
})

beforeAll(() => {
    const made = d1()
    database = made.database
    // These tests are about the lock itself; the device secret has its own test.
    env = { DB: made.db, LOCKED_GRACE_UNTIL: String(Date.now() + 60_000) }
    database.exec(`
CREATE TABLE entities (name TEXT PRIMARY KEY, kind TEXT NOT NULL, groups TEXT NOT NULL) STRICT;
CREATE TABLE sessions (id TEXT PRIMARY KEY, starts_at INTEGER NOT NULL, ends_at INTEGER NOT NULL,
 closed_at INTEGER, rate REAL NOT NULL, wildcard INTEGER NOT NULL) STRICT;
CREATE TABLE session_targets (session_id TEXT NOT NULL, entity_name TEXT NOT NULL, PRIMARY KEY(session_id, entity_name)) STRICT;
CREATE TABLE ledger (id TEXT PRIMARY KEY, at INTEGER NOT NULL, delta_seconds INTEGER NOT NULL,
 kind TEXT NOT NULL, reason TEXT NOT NULL, operation TEXT UNIQUE) STRICT;
CREATE TABLE devices (id TEXT PRIMARY KEY, platform TEXT NOT NULL, token TEXT NOT NULL, updated_at INTEGER NOT NULL) STRICT;
CREATE TABLE feature_state (name TEXT PRIMARY KEY, enabled INTEGER NOT NULL, updated_at INTEGER NOT NULL) STRICT;
CREATE TABLE passkey_credentials (id TEXT PRIMARY KEY, public_key TEXT NOT NULL, counter INTEGER NOT NULL, created_at INTEGER NOT NULL, transports TEXT) STRICT;
CREATE TABLE passkey_challenges (challenge TEXT PRIMARY KEY, kind TEXT NOT NULL, expires_at INTEGER NOT NULL) STRICT;
CREATE TABLE passkey_enrolments (token TEXT PRIMARY KEY, expires_at INTEGER NOT NULL) STRICT;
CREATE TABLE passkey_sessions (token TEXT PRIMARY KEY, expires_at INTEGER NOT NULL) STRICT;
CREATE TABLE oauth_clients (id TEXT PRIMARY KEY, name TEXT NOT NULL, redirect_uris TEXT NOT NULL, created_at INTEGER NOT NULL) STRICT;
CREATE TABLE oauth_consents (hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, redirect_uri TEXT NOT NULL,
 challenge TEXT NOT NULL, scope TEXT NOT NULL, state TEXT NOT NULL, expires_at INTEGER NOT NULL) STRICT;
CREATE TABLE oauth_codes (hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, redirect_uri TEXT NOT NULL,
 challenge TEXT NOT NULL, scope TEXT NOT NULL, expires_at INTEGER NOT NULL) STRICT;
CREATE TABLE oauth_tokens (hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, kind TEXT NOT NULL,
 scope TEXT NOT NULL, expires_at INTEGER NOT NULL) STRICT;
INSERT INTO ledger (id, at, delta_seconds, kind, reason) VALUES ('fund', 0, 3600, 'deposit', 'fixture');
INSERT INTO feature_state VALUES ('app-switch', 1, 0);
INSERT INTO entities VALUES ('com.android.vending','android','["phone","com.android.vending"]');
INSERT INTO entities VALUES ('x.com','dns','["x.com"]');
INSERT INTO entities VALUES ('vp','cli','["vp"]');
`)
})

describe('the switches', () => {
    it('reads the switch the app asks about', async () => {
        expect(
            await call(router.featureState, undefined, { context: context() }),
        ).toEqual({
            features: [{ name: 'app-switch', enabled: true, updatedAt: 0 }],
        })
        // A switch the server has never heard of is just another row.
        await call(
            router.featureSet,
            { name: 'anything-else', enabled: true },
            { context: context() },
        )
        const all = await call(router.featureState, undefined, { context: context() })
        expect(all.features.map((row: any) => row.name).sort()).toEqual([
            'anything-else',
            'app-switch',
        ])
        await call(router.featureClear, { name: 'anything-else' }, { context: context() })
    })
})

describe('the lock', () => {
    it('locks everything when nothing is open', async () => {
        const locked = await call(router.locked, undefined, { context: context() })
        expect(locked.map((row: any) => row.name).sort()).toEqual([
            'com.android.vending',
            'vp',
            'x.com',
        ])
    })

    it('refuses a rate that is not a finite, non-negative number', async () => {
        await expect(
            call(
                router.unlockSet,
                { until: Date.now() + 60_000, rate: -1 },
                { context: context() },
            ),
        ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    })

    it('opens at 1x when no price is stated, whatever the switches say', async () => {
        database.exec("UPDATE feature_state SET enabled = 0 WHERE name = 'app-switch'")
        // With nothing open there is no price to quote; the caller states one.
        const view = await call(router.unlock, undefined, { context: context() })
        expect(view.rate).toBe(1)
        const until = Date.now() + 60_000
        expect(
            await call(router.unlockSet, { until }, { context: context() }),
        ).toEqual({ locked: false, relockAt: until })
        const booked = database
            .prepare('SELECT rate FROM sessions WHERE closed_at IS NULL')
            .get() as any
        expect(booked.rate).toBe(1)
        await call(router.unlockSet, { until: 0 }, { context: context() })
        database.exec("UPDATE feature_state SET enabled = 1 WHERE name = 'app-switch'")
    })

    it('opens everything and then reports nothing to lock', async () => {
        const until = Date.now() + 60_000
        const opened = await call(
            router.unlockSet,
            { until, rate: 1 },
            { context: context() },
        )
        expect(opened).toEqual({ locked: false, relockAt: until })
        expect(await call(router.locked, undefined, { context: context() })).toEqual([])
        const view = await call(router.unlock, undefined, { context: context() })
        expect(view.locked).toBe(false)
        expect(view.targets).toEqual([])
    })

    it('closes again and books what was open', async () => {
        // The window was open for two minutes, so the close books that time.
        database.prepare('UPDATE sessions SET starts_at = starts_at - 120000').run()
        const closed = await call(router.unlockSet, { until: 0 }, { context: context() })
        expect(closed.locked).toBe(true)
        const rows = database
            .prepare("SELECT delta_seconds, kind FROM ledger WHERE kind = 'withdraw'")
            .all()
        expect(rows.length).toBe(1)
        expect((rows[0] as any).delta_seconds).toBeLessThanOrEqual(0)
    })

    it('opens a group by its name, which is what every entity also is', async () => {
        const until = Date.now() + 60_000
        await call(
            router.unlockSet,
            { until, targets: ['phone'] },
            { context: context() },
        )
        const view = await call(router.unlock, undefined, { context: context() })
        expect(view.targets.map((row: any) => row.name)).toEqual([
            'com.android.vending',
        ])
        await call(router.unlockSet, { until: 0 }, { context: context() })
    })

    it('refuses a group the catalog does not have', async () => {
        await expect(
            call(
                router.unlockSet,
                { until: Date.now() + 60_000, targets: ['nope'] },
                { context: context() },
            ),
        ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    })

    it('opens only the targets it names, at the rate it is given', async () => {
        const until = Date.now() + 120_000
        await call(
            router.unlockSet,
            { until, targets: ['vp'], rate: 0 },
            { context: context() },
        )
        const view = await call(router.unlock, undefined, { context: context() })
        expect(view.locked).toBe(false)
        expect(view.rate).toBe(0)
        expect(view.targets.map((row: any) => row.name)).toEqual(['vp'])
        // A switch is storage: turning it off does not close the window.
        await call(router.featureClear, { name: 'app-switch' }, { context: context() })
        expect((await call(router.unlock, undefined, { context: context() })).locked).toBe(false)
        await call(router.unlockSet, { until: 0 }, { context: context() })
        await call(router.featureSet, { name: 'app-switch', enabled: true }, { context: context() })
    })

    it('keeps the balance through the balance endpoint', async () => {
        const before = await call(router.balanceView, undefined, { context: context() })
        const after = await call(
            router.balanceAppend,
            { deltaSeconds: 600, reason: 'mission' },
            { context: context() },
        )
        expect(after.balanceSeconds).toBe(before.balanceSeconds + 600)
    })

    it('books one entry when the same operation arrives twice', async () => {
        const before = await call(router.balanceView, undefined, { context: context() })
        const first = await call(
            router.balanceAppend,
            { deltaSeconds: 300, reason: 'anki', operation: 'test-op-0001' },
            { context: context() },
        )
        const again = await call(
            router.balanceAppend,
            { deltaSeconds: 300, reason: 'anki', operation: 'test-op-0001' },
            { context: context() },
        )
        expect(first.applied).toBe(true)
        expect(again.applied).toBe(false)
        expect(first.balanceSeconds).toBe(before.balanceSeconds + 300)
        expect(again.balanceSeconds).toBe(first.balanceSeconds)
    })

    it('opens the emergency unlock past the balance and books it negative', async () => {
        const until = Date.now() + 3_600_000
        const opened = await call(
            router.unlockSet,
            { until, rate: 2 },
            { context: context() },
        )
        expect(opened).toEqual({ locked: false, relockAt: until })
        // An hour of the double rate costs more than the fixture holds; the close
        // books what was open and leaves the balance below zero.
        database.prepare('UPDATE sessions SET starts_at = starts_at - 3_600_000').run()
        await call(router.unlockSet, { until: 0 }, { context: context() })
        const after = await call(router.balanceView, undefined, { context: context() })
        expect(after.balanceSeconds).toBeLessThan(0)
    })

})
