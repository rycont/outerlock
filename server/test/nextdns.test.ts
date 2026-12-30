import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { sync } from '../src/nextdns.ts'
import { d1 } from './d1.ts'

let env: any
let database: import('node:sqlite').DatabaseSync

const calls: { method: string; path: string; active?: boolean }[] = []
let live: { id: string; active: boolean }[] = []

const stub = () => {
    vi.stubGlobal('fetch', async (url: string, init: any = {}) => {
        const path = new URL(url).pathname
        if (!init.method) {
            calls.push({ method: 'GET', path })
            return Response.json({ data: live })
        }
        const body = JSON.parse(init.body ?? '{}')
        calls.push({ method: init.method, path, active: body.active })
        return new Response(null, { status: 204 })
    })
}

beforeAll(() => {
    const made = d1()
    database = made.database
    env = { AUTHORITY: made.db, NEXTDNS_API_KEY: 'fixture-key' }
    database.exec(`
CREATE TABLE entities (name TEXT PRIMARY KEY, kind TEXT NOT NULL, groups TEXT NOT NULL) STRICT;
CREATE TABLE sessions (id TEXT PRIMARY KEY, starts_at INTEGER NOT NULL, ends_at INTEGER NOT NULL,
 closed_at INTEGER, rate_num INTEGER NOT NULL, rate_den INTEGER NOT NULL, wildcard INTEGER NOT NULL) STRICT;
CREATE TABLE session_targets (session_id TEXT NOT NULL, entity_name TEXT NOT NULL, PRIMARY KEY(session_id, entity_name)) STRICT;
CREATE TABLE ledger (id TEXT PRIMARY KEY, at INTEGER NOT NULL, delta_seconds INTEGER NOT NULL,
 kind TEXT NOT NULL, reason TEXT NOT NULL) STRICT;
INSERT INTO entities VALUES ('x.com','dns','[]');
INSERT INTO entities VALUES ('instagram.com','dns','[]');
INSERT INTO entities VALUES ('vp','cli','[]');
`)
})

afterEach(() => {
    vi.unstubAllGlobals()
    calls.length = 0
    live = []
    database.exec('DELETE FROM sessions')
})

const active = (domain: string) => {
    const call = calls.find((item) => item.path.endsWith(`/denylist/${domain}`))
    return call?.active
}

describe('the NextDNS sync', () => {
    it('blocks every dns entity while nothing is open', async () => {
        stub()
        await sync(env)
        expect(active('x.com')).toBe(true)
        expect(active('instagram.com')).toBe(true)
        expect(calls.some((call) => call.path.endsWith('/denylist/vp'))).toBe(false)
    })

    it('unblocks only what the open session covers', async () => {
        live = [
            { id: 'x.com', active: true },
            { id: 'instagram.com', active: true },
        ]
        const now = Date.now()
        database
            .prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?,?)')
            .run('open', now, now + 60_000, null, 1, 1, 0)
        database
            .prepare('INSERT INTO session_targets VALUES (?,?)')
            .run('open', 'x.com')
        stub()
        await sync(env)
        expect(active('x.com')).toBe(false)
        // The uncovered one was already active, so it is not touched again.
        expect(calls.filter((call) => call.method === 'PATCH').length).toBe(1)
    })

    it('blocks nothing while everything is open', async () => {
        live = [
            { id: 'x.com', active: true },
            { id: 'instagram.com', active: true },
        ]
        const now = Date.now()
        database
            .prepare('INSERT INTO sessions VALUES (?,?,?,?,?,?,?)')
            .run('open', now, now + 60_000, null, 1, 1, 1)
        stub()
        await sync(env)
        expect(active('x.com')).toBe(false)
        expect(active('instagram.com')).toBe(false)
    })

    it('writes nothing when the denylist already matches', async () => {
        live = [
            { id: 'x.com', active: true },
            { id: 'instagram.com', active: true },
        ]
        stub()
        await sync(env)
        expect(calls.filter((call) => call.method === 'PATCH')).toEqual([])
    })

    it('turns off a domain the catalog no longer tracks', async () => {
        live = [
            { id: 'x.com', active: true },
            { id: 'instagram.com', active: true },
            { id: 'old.example', active: true },
        ]
        stub()
        await sync(env)
        expect(active('old.example')).toBe(false)
    })

    it('reports the diff and writes nothing in a dry run', async () => {
        stub()
        const changes = await sync({ ...env, NEXTDNS_DRYRUN: '1' })
        expect(changes).toEqual([
            { domain: 'x.com', active: true },
            { domain: 'instagram.com', active: true },
        ])
        expect(calls.filter((call) => call.method === 'PATCH')).toEqual([])
    })

    it('does nothing without an API key', async () => {
        stub()
        await sync({ AUTHORITY: env.AUTHORITY })
        expect(calls).toEqual([])
    })
})
