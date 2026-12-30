// The HTTP adapter has to serve the paths that already exist, with the shapes
// that already exist, and it has to leave every other path to the caller.
import assert from 'node:assert/strict'
import test from 'node:test'
import { serveCommand } from '../src/http.ts'

const answer = (name, input) => {
    const calls = []
    const run = async (command, body) => {
        calls.push([command, body])
        return { locked: true, packages: ['dev.example'], enabled: false, balanceSeconds: 60, rate: 2, targets: ['a'], [name]: true, ...input }
    }
    return { calls, run }
}

test('a command keeps its existing path and method', async () => {
    const { calls, run } = answer()
    const response = await serveCommand(new Request('https://x/api/lock', { method: 'POST' }), run)
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), {})
    assert.deepEqual(calls, [['lock', {}]])
})

test('reads answer with the shape the app already parses', async () => {
    const { run } = answer()
    const locked = await serveCommand(new Request('https://x/locked'), run)
    assert.equal(locked.status, 200)
    assert.deepEqual(await locked.json(), { locked: true, packages: ['dev.example'] })
    const social = await serveCommand(new Request('https://x/api/social-mode'), run)
    assert.deepEqual(await social.json(), { enabled: false })
    const balance = await serveCommand(new Request('https://x/balance'), run)
    assert.deepEqual(await balance.json(), { balanceSeconds: 60 })
})

test('a body reaches the command as the input it declares', async () => {
    const { calls, run } = answer()
    const response = await serveCommand(
        new Request('https://x/api/credit', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ seconds: 90, operationId: 'op-1' }),
        }),
        run,
    )
    assert.equal(response.status, 200)
    assert.deepEqual(calls, [['credit', { seconds: 90, operationId: 'op-1' }]])
})

test('a query read passes its parameter', async () => {
    const { calls, run } = answer()
    await serveCommand(new Request('https://x/feature-state?name=social'), run)
    assert.deepEqual(calls, [['featureState', { name: 'social' }]])
})

test('paths that are not commands fall through', async () => {
    const { run } = answer()
    assert.equal(await serveCommand(new Request('https://x/auth/passkeys'), run), null)
    assert.equal(await serveCommand(new Request('https://x/releases/version/current.json'), run), null)
})
