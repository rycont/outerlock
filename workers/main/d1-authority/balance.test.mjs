import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { Miniflare } from 'miniflare'
import { appendOwnerBalance } from './balance.mjs'
import { registerDevice, unregisterDevice } from './devices.mjs'

const sql = (name) => readFileSync(new URL(name, import.meta.url), 'utf8')

async function withDb(body) {
    const m = new Miniflare({
        workers: [
            {
                config: {
                    name: 'balance-fixture',
                    compatibilityDate: '2026-09-07',
                    env: { DB: { type: 'd1', id: '3c1f7a52-8b64-4d1e-9f07-6a2d5e8c4b13' } },
                    manifest: {
                        mainModule: 'index.js',
                        modules: {
                            'index.js': {
                                type: 'esm',
                                contents: 'export default {fetch(){return new Response()}}',
                            },
                        },
                    },
                },
            },
        ],
    })
    try {
        const db = await m.getD1Database('DB', 'balance-fixture')
        const q = (text, ...args) => db.prepare(text).bind(...args)
        await db.batch(
            sql('./schema.sql')
                .split(';')
                .filter((s) => s.trim())
                .map((s) => q(s)),
        )
        await q(sql('./migrations/003-feature-state.sql')).run()
        await q("INSERT INTO ledger VALUES(1,'fund',0,600,'deposit','fixture','{}')").run()
        await body(db, q)
    } finally {
        await m.dispose()
    }
}

test('an owner append credits the ledger once and replays without a second row', async () => {
    await withDb(async (db, q) => {
        const cmd = { operationId: 'op-1', deltaSeconds: 120, reason: '공부해서 적립' }
        const first = await appendOwnerBalance(db, cmd, 5_000)
        assert.equal(first.status, 200)
        assert.equal(first.balanceSeconds, 720)
        assert.equal(first.applied, true)
        const replay = await appendOwnerBalance(db, cmd, 6_000)
        assert.equal(replay.applied, false)
        assert.equal(replay.balanceSeconds, 720)
        assert.equal((await q('SELECT COUNT(*) AS n FROM ledger').first()).n, 2)
        const changed = await appendOwnerBalance(
            db,
            { ...cmd, deltaSeconds: 999 },
            7_000,
        )
        assert.equal(changed.status, 409)
        assert.equal(changed.error, 'replay_mismatch')
    })
})

test('a withdrawal never takes the balance below zero', async () => {
    await withDb(async (db, q) => {
        const over = await appendOwnerBalance(
            db,
            { operationId: 'op-2', deltaSeconds: -601, reason: '차감' },
            5_000,
        )
        assert.equal(over.status, 409)
        assert.equal(over.error, 'insufficient')
        const ok = await appendOwnerBalance(
            db,
            { operationId: 'op-3', deltaSeconds: -600, reason: '차감' },
            5_000,
        )
        assert.equal(ok.status, 200)
        assert.equal(ok.balanceSeconds, 0)
        const rows = await q('SELECT COUNT(*) AS n FROM ledger').first()
        assert.equal(rows.n, 2)
    })
})

test('invalid owner appends are refused before any write', async () => {
    await withDb(async (db) => {
        for (const cmd of [
            { operationId: '', deltaSeconds: 10, reason: 'x' },
            { operationId: 'op-4', deltaSeconds: 0, reason: 'x' },
            { operationId: 'op-5', deltaSeconds: 10, reason: '' },
            { operationId: 'op-6', deltaSeconds: 1.5, reason: 'x' },
            { operationId: 'op-7', deltaSeconds: 10, reason: 'a\u0000b' },
        ])
            assert.equal((await appendOwnerBalance(db, cmd, 1_000)).status, 400)
    })
})

test('a device registers once per token and can be removed', async () => {
    await withDb(async (db, q) => {
        const first = await registerDevice(
            db,
            { platform: 'android', fcmToken: 'fcm-token-abcdefghijkl' },
            1_000,
        )
        assert.equal(first.status, 200)
        const again = await registerDevice(
            db,
            { platform: 'android', fcmToken: 'fcm-token-abcdefghijkl' },
            2_000,
        )
        assert.equal(again.id, first.id)
        assert.equal((await q('SELECT COUNT(*) AS n FROM devices').first()).n, 1)
        assert.equal(
            (await registerDevice(db, { platform: 'windows', fcmToken: 'x'.repeat(20) }, 1_000)).status,
            400,
        )
        assert.equal((await unregisterDevice(db, first.id)).removed, true)
        assert.equal((await q('SELECT COUNT(*) AS n FROM devices').first()).n, 0)
    })
})
