import assert from 'node:assert/strict'
import test from 'node:test'
import { handleSessionUnlock } from '../src/unlock-actions.js'
import { handleSocialOff } from '../src/social-mode.js'
import { runMainCommand } from '../src/main-commands.js'

const origin = 'https://outerlock.example.invalid'
const request = (path, body) =>
    new Request(origin + path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
    })

test('public, owner app, and verified mail cannot select each others commands', () => {
    const untouched = () => assert.fail('authority unexpectedly reached')
    const ports = {
        authority: untouched,
        mailCredit: untouched,
        mailLock: untouched,
        mailCoursework: untouched,
    }
    for (const [ingress, kind] of [
        ['owner', 'access'],
        ['owner', 'social-mode'],
        ['owner', 'credit'],
        ['mail', 'unlock'],
        ['mail', 'social-disable'],
        ['public-read', 'lock'],
        ['public-read', 'unlock-terms'],
        ['owner', 'emergency-access'],
        ['wrong-ingress', 'social-enabled'],
        ['mail', 'constructor'],
        ['owner', '__proto__'],
    ]) {
        assert.throws(
            () => runMainCommand(ports, ingress, kind, { ingress: 'mail' }),
            /unsupported command for ingress/,
        )
    }
})

test('unlock and social-off handlers validate and pass the request through', async () => {
    const calls = []
    const ports = {
        authority: () => ({
            applyOwnerUnlock: (command) => {
                calls.push(command)
                return { status: 409, error: 'already_open' }
            },
            readUnlockTerms: () => ({ social: false, rate: 2 }),
            disableSocial: () => ({ result: 'applied' }),
        }),
    }
    const unlock = (req) =>
        handleSessionUnlock(req, {
            read: () => runMainCommand(ports, 'session', 'unlock-terms'),
            run: (command) => runMainCommand(ports, 'session', 'unlock', command),
        })
    for (const body of [
        { until: 1797562800000 },
        { until: 1797562800000, rate: 2, emergency: true },
        { until: 1797562800000, rate: 2, groups: ['*'] },
    ])
        assert.equal((await unlock(request('/api/unlock', body))).status, 400)
    assert.deepEqual(calls, [])
    const command = { until: 1797562800000, rate: 2 }
    const reply = await unlock(request('/api/unlock', command))
    assert.equal(reply.status, 409)
    assert.deepEqual(await reply.json(), { error: 'already_open' })
    assert.deepEqual(calls, [command])
    assert.deepEqual(await (await unlock(request('/api/unlock'))).json(), { social: false, rate: 2 })
    const off = await handleSocialOff(request('/api/social-mode/off', {}), {
        run: () => runMainCommand(ports, 'session', 'social-disable'),
    })
    assert.equal(off.status, 200)
})

test('mail bridge passes verified operation data and existing receipt through unchanged', async () => {
    const command = { id: 'fixture-op', receiveTime: 1797562700000, expectedRevision: 42, rateNum: 0, rateDen: 1 }
    const receipt = Object.freeze({ result: 'unchanged', receipt: 'fixture-receipt' })
    const ports = { authority: () => ({ openFromMail: async (seen) => {
        assert.equal(seen, command)
        return receipt
    } }) }
    assert.equal(await runMainCommand(ports, 'mail', 'access', command), receipt)
    assert.equal(await runMainCommand(ports, 'mail', 'access', command), receipt)
})
