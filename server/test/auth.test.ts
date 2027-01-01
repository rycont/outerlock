import { call } from '@orpc/server'
import { beforeAll, describe, expect, it } from 'vitest'
import { router } from '../src/api.ts'
import { d1 } from './d1.ts'

const ORIGIN = 'https://outerlock.rycont.workers.dev'
const token = 'T'.repeat(43)
const secret = 'S'.repeat(43)

let env: any
let database: import('node:sqlite').DatabaseSync

const context = (init: { method?: string; headers?: Record<string, string>; url?: string } = {}) => ({
    env,
    ctx: { waitUntil: () => {} } as any,
    request: new Request(init.url ?? `${ORIGIN}/unlock`, {
        method: init.method ?? 'GET',
        headers: init.headers,
    }),
})

const code = async (run: () => Promise<unknown>) => {
    try {
        await run()
        return 'ok'
    } catch (error: any) {
        return error.code
    }
}

beforeAll(() => {
    const made = d1()
    database = made.database
    env = { DB: made.db, PASSKEY_ORIGIN: ORIGIN }
    database.exec(`
CREATE TABLE entities (name TEXT PRIMARY KEY, kind TEXT NOT NULL, groups TEXT NOT NULL) STRICT;
CREATE TABLE sessions (id TEXT PRIMARY KEY, starts_at INTEGER NOT NULL, ends_at INTEGER NOT NULL,
 closed_at INTEGER, rate REAL NOT NULL, wildcard INTEGER NOT NULL) STRICT;
CREATE TABLE session_targets (session_id TEXT NOT NULL, entity_name TEXT NOT NULL, PRIMARY KEY(session_id, entity_name)) STRICT;
CREATE TABLE ledger (id TEXT PRIMARY KEY, at INTEGER NOT NULL, delta_seconds INTEGER NOT NULL,
 kind TEXT NOT NULL, reason TEXT NOT NULL, operation TEXT UNIQUE) STRICT;
CREATE TABLE devices (id TEXT PRIMARY KEY, platform TEXT NOT NULL, token TEXT NOT NULL, secret TEXT, updated_at INTEGER NOT NULL) STRICT;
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
`)
    database
        .prepare('INSERT INTO passkey_sessions VALUES (?, ?)')
        .run(token, Date.now() + 60_000)
})

describe('who may call an owner endpoint', () => {
    it('refuses a write with no credential and no origin', async () => {
        expect(
            await code(() =>
                call(router.unlockSet, { until: 0 }, {
                    context: context({ method: 'POST' }),
                }),
            ),
        ).toBe('FORBIDDEN')
    })

    it('refuses a cookie write from another origin', async () => {
        expect(
            await code(() =>
                call(router.unlockSet, { until: 0 }, {
                    context: context({
                        method: 'POST',
                        headers: {
                            cookie: `__Host-outerlock-session=${token}`,
                            origin: 'https://example.invalid',
                        },
                    }),
                }),
            ),
        ).toBe('FORBIDDEN')
    })

    it('answers unauthorized for an unknown or expired token', async () => {
        expect(
            await code(() =>
                call(router.unlock, undefined, {
                    context: context({
                        headers: { authorization: `Bearer ${'X'.repeat(43)}` },
                    }),
                }),
            ),
        ).toBe('UNAUTHORIZED')
    })

    it('answers not found off the passkey origin', async () => {
        expect(
            await code(() =>
                call(router.unlock, undefined, {
                    context: context({
                        url: 'https://elsewhere.invalid/unlock',
                        headers: { authorization: `Bearer ${token}` },
                    }),
                }),
            ),
        ).toBe('NOT_FOUND')
    })

    it('lets a live session through', async () => {
        const view = await call(router.unlock, undefined, {
            context: context({ headers: { authorization: `Bearer ${token}` } }),
        })
        expect(view.locked).toBe(true)
    })

    it('lets a device secret do what a session does', async () => {
        // One key, one set of rights: the device carries the key, so the device
        // can open a window exactly like the signed-in page can.
        database
            .prepare('INSERT INTO devices VALUES (?, ?, ?, ?, ?)')
            .run('dev-1', 'linux', 'push', secret, Date.now())
        const opened = await call(
            router.unlockSet,
            { until: Date.now() + 60_000, rate: 1 },
            {
                context: context({
                    method: 'POST',
                    headers: { 'x-outerlock-device': secret },
                }),
            },
        )
        expect(opened.locked).toBe(false)
        // And a session reads what a device reads.
        const rows = await call(router.locked, undefined, {
            context: context({ headers: { authorization: `Bearer ${token}` } }),
        })
        expect(Array.isArray(rows)).toBe(true)
        await call(router.unlockSet, { until: 0 }, {
            context: context({
                method: 'POST',
                headers: { 'x-outerlock-device': secret },
            }),
        })
    })

    it('lets a verified mail sender through without a session', async () => {
        const view = await call(router.unlock, undefined, {
            context: { ...context(), mail: true },
        })
        expect(view.locked).toBe(true)
    })
})
