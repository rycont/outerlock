import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { readMailAccessPrecondition, readState } from './authority.mjs'
import { mailSet } from './compat.mjs'

const now = 1_800_000_000_000
const operationId = (n) => n.toString(16).padStart(64, '0')
function fixture() {
    const sqlite = new DatabaseSync(':memory:')
    for (const path of [
        './schema.sql',
        './migrations/001-access-current-shadow.sql',
        './migrations/002-access-operation-receipts.sql',
    ]) {
        if (path.endsWith('001-access-current-shadow.sql'))
            sqlite.exec(`INSERT INTO sessions VALUES('seed','normal',1,0,0,0,1,1,0,'{}');
                INSERT INTO ledger(id,at_ms,delta_seconds,kind,evidence,source_json) VALUES('fund',0,600,'deposit','fixture','{}');
                INSERT INTO entities VALUES('pkg:one','pkg','One','["one"]',1,1,'{}');`)
        sqlite.exec(readFileSync(new URL(path, import.meta.url), 'utf8'))
    }
    function prepare(sql, args = []) {
        return {
            bind: (...bound) => prepare(sql, bound),
            first: async () => sqlite.prepare(sql).get(...args),
            all: async () => ({ results: sqlite.prepare(sql).all(...args) }),
            run: () => ({ meta: sqlite.prepare(sql).run(...args) }),
        }
    }
    let beforeBatch
    const db = {
        prepare,
        async batch(statements) {
            beforeBatch?.()
            beforeBatch = undefined
            sqlite.exec('BEGIN')
            try {
                const result = statements.map((statement) => statement.run())
                sqlite.exec('COMMIT')
                return result
            } catch (error) {
                sqlite.exec('ROLLBACK')
                throw error
            }
        },
    }
    return {
        observe: (at = now) => readMailAccessPrecondition(db, at, 'primary'),
        access: (id, ifCurrent, overrides = {}, at = now) =>
            mailSet(db, {
                receiveTime: now,
                until: now + 60_000,
                groups: ['*'],
                id: operationId(id),
                ifCurrent,
                ...overrides,
            }, at, 'primary', true),
        state: (at = now) => readState(db, at, 'primary'),
        ledger: () => sqlite.prepare('SELECT SUM(delta_seconds) AS v FROM ledger').get().v,
        race: (sql) => { beforeBatch = () => sqlite.exec(sql) },
        close: () => sqlite.close(),
    }
}

test('revisionless conditional mail: new state, stale conflict, replay, old command compatibility', async () => {
    const f = fixture()
    try {
        const { result, ifCurrent } = await f.observe()
        assert.equal(result, 'ready')
        const open = await f.access(1, ifCurrent)
        assert.equal(open.result, 'applied')
        assert.equal(open.deltaSeconds, -60)
        assert.equal((await f.access(1, ifCurrent)).replayed, true)
        assert.equal((await f.access(2, ifCurrent, { groups: ['one'] })).result, 'conflict')
        assert.equal((await f.access(2, ifCurrent, { absoluteUpdate: true })).result, 'invalid')
        assert.equal(f.ledger(), 540)
        assert.deepEqual((await f.state()).open, ['*'])
        assert.equal((await f.access(2, undefined, { expectedRevision: open.revision, groups: ['one'] })).result, 'applied')
        assert.deepEqual((await f.state()).open, ['pkg:one'])
    } finally { f.close() }
})

test('old observation cannot reopen at natural expiry or overwrite an in-place change at commit', async () => {
    const f = fixture()
    try {
        const { ifCurrent } = await f.observe()
        await f.access(1, ifCurrent)
        const seen = (await f.observe()).ifCurrent
        assert.equal((await f.access(2, seen, { until: now + 100_000 }, now + 60_000)).result, 'conflict')
        f.race("UPDATE sessions SET rate_num=2 WHERE id=(SELECT session_id FROM access_current WHERE singleton=1)")
        assert.equal((await f.access(2, seen, { until: now + 100_000 })).result, 'conflict')
        assert.equal(f.ledger(), 540)
    } finally { f.close() }
})
