// 사회적 상황 모드를 끄는 것은 그 모드가 연 세션만 닫는다. 다른 방식으로 열린
// 창(긴급 해제 등)은 그대로 둔다. 앱은 DELETE /feature-state/social-mode로
// 모드를 끄므로, 그 경로가 부르는 disarmSocial이 이 경계를 지키는지 본다.
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { Miniflare } from 'miniflare'
import { disarmSocial } from '../src/social-mode.js'

const sql = (name) => readFileSync(new URL(name, import.meta.url), 'utf8')

class Storage {
    constructor(value) {
        this.value = value
    }
    async get() {
        return this.value
    }
    async put(_key, value) {
        this.value = value
    }
}

async function withDb(body) {
    const m = new Miniflare({
        workers: [
            {
                config: {
                    name: 'social-off-fixture',
                    compatibilityDate: '2026-09-07',
                    env: { DB: { type: 'd1', id: '2b6e7c4d-8f10-4c3e-9a51-9f7b2d1a6d38' } },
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
        const db = await m.getD1Database('DB', 'social-off-fixture')
        const q = (text, ...args) => db.prepare(text).bind(...args)
        await db.batch(
            sql('./schema.sql')
                .split(';')
                .filter((s) => s.trim())
                .map((s) => q(s)),
        )
        for (const name of [
            '001-access-current-shadow.sql',
            '002-access-operation-receipts.sql',
            '003-feature-state.sql',
        ])
            await q(sql('./migrations/' + name)).run()
        await body(db, q)
    } finally {
        await m.dispose()
    }
}

const now = 1_800_000_000_000
const open = (q, id, revision, source) =>
    q(
        `INSERT INTO sessions(id,kind,revision,starts_at,ends_at,closed_at,rate_num,rate_den,wildcard,source_json) VALUES(?, 'normal', ?, ?, ?, NULL, 1, 1, 1, ?)`,
        id,
        revision,
        now - 60_000,
        now + 600_000,
        JSON.stringify({ accessSource: source }),
    ).run()

const closedAt = async (q, id) =>
    (await q('SELECT closed_at FROM sessions WHERE id = ?', id).first())?.closed_at

test('turning social mode off closes the session social mode opened', async () => {
    await withDb(async (db, q) => {
        await open(q, 'social', 10, 'owner-social')
        const storage = new Storage({ enabled: true, receiveTime: now - 1, id: 'x' })
        const result = await disarmSocial(db, storage, { now })
        assert.equal(result.result, 'applied')
        assert.equal(await closedAt(q, 'social'), now)
        assert.equal(storage.value.enabled, false)
    })
})

test('a window social mode never opened survives it', async () => {
    await withDb(async (db, q) => {
        await open(q, 'emergency', 10, 'owner-emergency')
        const storage = new Storage({ enabled: true, receiveTime: now - 1, id: 'x' })
        const result = await disarmSocial(db, storage, { now })
        assert.equal(await closedAt(q, 'emergency'), null)
        assert.equal(storage.value.enabled, false)
        assert.equal(result.result, 'applied')
    })
})
