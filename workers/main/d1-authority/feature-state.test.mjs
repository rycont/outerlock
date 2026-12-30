import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { Miniflare } from 'miniflare'
import {
    readFeature,
    seedFeature,
    setFeatureFromMail,
    writeFeature,
} from './feature-state.mjs'

const sql = (name) => readFileSync(new URL(name, import.meta.url), 'utf8')

async function withDb(body) {
    const m = new Miniflare({
        workers: [
            {
                config: {
                    name: 'feature-fixture',
                    compatibilityDate: '2026-09-07',
                    env: { DB: { type: 'd1', id: '9f7b2d1a-6d38-4c3e-9a51-2b6e7c4d8f10' } },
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
        const db = await m.getD1Database('DB', 'feature-fixture')
        const q = (text, ...args) => db.prepare(text).bind(...args)
        await db.batch(
            sql('./schema.sql')
                .split(';')
                .filter((s) => s.trim())
                .map((s) => q(s)),
        )
        await q(sql('./migrations/003-feature-state.sql')).run()
        await body(db, q)
    } finally {
        await m.dispose()
    }
}

test('a feature row is written, read back, and keeps its actor', async () => {
    await withDb(async (db, q) => {
        assert.equal(await readFeature(db, 'social-mode'), null)
        await writeFeature(db, 'social-mode', true, {
            updatedBy: 'session',
            now: 1_000,
        })
        const row = await readFeature(db, 'social-mode')
        assert.equal(row.enabled, true)
        assert.equal(row.updatedBy, 'session')
        assert.equal(row.updatedAt, 1_000)
        await writeFeature(db, 'social-mode', false, { updatedBy: 'session', now: 2_000 })
        assert.equal((await readFeature(db, 'social-mode')).enabled, false)
        assert.equal((await q('SELECT COUNT(*) AS n FROM feature_state').first()).n, 1)
    })
})

test('the seed copies the live ON record once and never overwrites it', async () => {
    await withDb(async (db) => {
        const stored = { enabled: true, receiveTime: 500, id: 'a'.repeat(64), armedAt: 500 }
        await seedFeature(db, 'social-mode', stored, 900)
        const seeded = await readFeature(db, 'social-mode')
        assert.equal(seeded.enabled, true)
        assert.equal(seeded.updatedBy, 'seed')
        assert.equal(seeded.source.id, 'a'.repeat(64))
        // A later owner decision wins, and re-running the seed does not undo it.
        await writeFeature(db, 'social-mode', false, { updatedBy: 'session', now: 1_200 })
        await seedFeature(db, 'social-mode', stored, 1_300)
        const after = await readFeature(db, 'social-mode')
        assert.equal(after.enabled, false)
        assert.equal(after.updatedBy, 'session')
    })
})

test('mail commands keep receipt ordering against the D1 row', async () => {
    await withDb(async (db) => {
        const first = { enabled: true, receiveTime: 1_000, id: 'b'.repeat(64) }
        assert.equal((await setFeatureFromMail(db, 'social-mode', first, 1_100)).result, 'applied')
        assert.equal((await setFeatureFromMail(db, 'social-mode', first, 1_200)).result, 'unchanged')
        const older = { enabled: false, receiveTime: 900, id: 'c'.repeat(64) }
        assert.equal((await setFeatureFromMail(db, 'social-mode', older, 1_300)).result, 'stale')
        const off = { enabled: false, receiveTime: 1_400, id: 'd'.repeat(64) }
        assert.equal((await setFeatureFromMail(db, 'social-mode', off, 1_500)).result, 'applied')
        const row = await readFeature(db, 'social-mode')
        assert.equal(row.enabled, false)
        assert.equal(row.updatedBy, 'mail')
        assert.equal(row.source.armedAt, null)
        const invalid = { enabled: 'yes', receiveTime: 1_600, id: 'e'.repeat(64) }
        assert.equal((await setFeatureFromMail(db, 'social-mode', invalid, 1_700)).result, 'invalid')
    })
})
