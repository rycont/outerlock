import assert from 'node:assert/strict'
import test from 'node:test'
import { readOpenTargetsProjection } from './locked-projection.mjs'

const entry = (kind, id, groups, fields = {}) => ({
    id,
    groups_json: JSON.stringify(groups),
    source_json: JSON.stringify({ kind, id, groups, ...fields }),
})
const alpha = entry('pkg', 'pkg:alpha.example', ['android-phone'])
const beta = entry('pkg', 'pkg:beta.example', ['android-phone'])
const dns = entry('dns', 'dns:example.com', ['web'], {
    phone: true,
    nextdns: true,
})
const extraGroup = entry('dns', 'dns:another.example', ['duplicate'], {
    pluck: true,
    lines: ['block https://example.com'],
})
const view = (state = {}, rows = [alpha, beta], now = 55) => {
    const db = {
        prepare: (statement) => ({ statement, bind: () => statement }),
        batch: async (queries) => {
            assert.equal(queries.length, 3)
            return [
                { results: [{
                    id: 'fixture-active',
                    starts_at: 25,
                    ends_at: 60,
                    closed_at: null,
                    rate_num: 1,
                    wildcard: 0,
                    legacy_revision_valid: 1,
                    target_ids: '["pkg:alpha.example"]',
                    ...state,
                }] },
                { results: [{ source_json: '{"blocklist":{"schema":1,"revision":1}}' }] },
                { results: rows },
            ]
        },
    }
    return readOpenTargetsProjection(db, now)
}

test('partial projection returns policy display ID and one end time per target', async () => {
    assert.deepEqual(await view(), {
        asOf: 55,
        fullOpenUntil: null,
        targets: [{ id: 'alpha.example', kind: 'Android', groups: ['android-phone'], expiresAt: 60 }],
    })
    const opened = await view({ target_ids: '["dns:example.com"]' }, [dns, extraGroup])
    assert.deepEqual(opened.targets, [{ id: 'example.com', kind: 'DNS', groups: ['nextdns', 'web'], expiresAt: 60 }])
})

test('full, expired, closed and unknown targets', async () => {
    const empty = { asOf: 55, fullOpenUntil: null, targets: [] }
    assert.deepEqual(await view({ wildcard: 1, rate_num: 0 }), { ...empty, fullOpenUntil: 60 })
    assert.deepEqual(await view({ ends_at: 55 }), empty)
    assert.deepEqual(await view({ closed_at: 50 }), empty)
    assert.deepEqual(await view({ target_ids: '["pkg:missing"]' }), empty)
    assert.deepEqual(await view({ legacy_revision_valid: 0 }), empty)
})
