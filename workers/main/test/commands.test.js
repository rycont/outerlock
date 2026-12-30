// The registry is the contract every entry point shares, so these tests pin the
// list itself and the metadata the HTTP and MCP adapters derive from it.
import assert from 'node:assert/strict'
import test from 'node:test'
import { getOpenAPIMeta } from '@orpc/openapi'
import { COMMAND_NAMES, COMMANDS } from '../src/commands.ts'

test('every command carries an OpenAPI method and path', () => {
    for (const name of COMMAND_NAMES) {
        const command = COMMANDS[name]
        assert.ok(command, name)
        const meta = getOpenAPIMeta(command.procedure)
        assert.ok(meta, name)
        assert.ok(['GET', 'POST'].includes(meta.method), name)
        assert.match(meta.path, /^\//, name)
    }
})

test('paths are unique and keep the ones already served', () => {
    const paths = COMMAND_NAMES.map((name) => {
        const meta = getOpenAPIMeta(COMMANDS[name].procedure)
        return `${meta.method} ${meta.path}`
    })
    assert.equal(new Set(paths).size, paths.length)
    for (const existing of ['POST /api/lock', 'POST /api/unlock', 'POST /api/social-mode/off', 'GET /locked']) {
        assert.ok(paths.includes(existing), existing)
    }
})

test('the command list is the whole surface', () => {
    assert.deepEqual(COMMAND_NAMES.slice().sort(), [
        'balance', 'credit', 'featureState', 'lock', 'lockState', 'socialEnabled',
        'socialOff', 'socialOn', 'unlock', 'unlockTerms',
    ])
})
