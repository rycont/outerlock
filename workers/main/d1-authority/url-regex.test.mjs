import assert from 'node:assert/strict'
import test from 'node:test'
import { entitiesFor } from './entities.mjs'
import { nextdnsDomains, pluckLines, validateBlocklist, validateEntry } from '../src/blocklist.js'

const pattern = String.raw`^https://github\.com/$`
const entry = { id: 'dns:github.com', kind: 'dns', urlRegex: [pattern] }
const legacy = { id: 'dns:ordinary.invalid', kind: 'dns', nextdns: true, pluck: true }
const row = (value, groups) => ({ id: value.id, source_json: JSON.stringify(value), groups_json: JSON.stringify(groups) })

test('browser regex round-trips in a separate projection without affecting other clients', () => {
    const list = validateBlocklist({ schema: 1, revision: 1, entries: [entry, legacy] }).list
    assert.deepEqual(list.entries[0], entry)
    assert.deepEqual(nextdnsDomains(list), ['ordinary.invalid'])
    assert.equal(pluckLines(list).includes(pattern), false)
    const rows = [row(entry, ['example', 'pluck', 'nextdns', 'curbox']), row(legacy, [])]
    const projection = entitiesFor(rows, list)
    assert.deepEqual(projection.find((item) => item.id === pattern), {
        id: pattern,
        kind: 'Network',
        groups: ['example', 'url-regex'],
    })
    assert.deepEqual(projection.filter((item) => item.kind === 'DNS').map((item) => item.id), ['ordinary.invalid'])
    assert.equal(projection.filter((item) => item.groups.includes('pluck')).some((item) => item.id === pattern), false)
    assert.equal(entitiesFor(rows, list, new Set([entry.id])).some((item) => item.id === pattern), false)
    assert.deepEqual(entitiesFor(rows, list, new Set(['*'])), [])
})

test('validator rejects unsafe or malformed patterns', () => {
    for (const malformed of [String.raw`^https://x\.invalid/(a+)+$`, String.raw`^https://x\.invalid/.*x.*$`, String.raw`^https://x\.invalid/\q$`, '^file:///x$', '^https://x.invalid/', 'https://x.invalid/$', null])
        assert.equal(validateEntry({ ...entry, urlRegex: [malformed] }), 'invalid browser URL regex')
    assert.equal(validateEntry({ ...entry, urlRegex: [pattern, pattern] }), 'invalid browser URL regex')
    assert.equal(validateEntry({ ...entry, urlRegex: [String.raw`^https?://x\.invalid/.*/view\?mode=1$`] }), null)
})
