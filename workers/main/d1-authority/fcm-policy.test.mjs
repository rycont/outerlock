import assert from 'node:assert/strict'
import test from 'node:test'
import { generateKeyPairSync } from 'node:crypto'
import {
    deliverFcmPolicy,
    fcmMessage,
    makeFcmSender,
    observeFcmPolicy,
} from '../src/fcm-policy.js'

function storage() {
    const state = new Map()
    let alarm
    return {
        get alarm() { return alarm },
        get: async (key) => structuredClone(state.get(key)),
        put: async (key, value) => state.set(key, structuredClone(value)),
        setAlarm: async (at) => { alarm = at },
        async transaction(callback) { return callback(this) },
    }
}

test('only effective state changes enqueue, even after a fresh process; lists are normal and lock transitions high', async () => {
    const db = storage(), out = []
    const open = { locked: false, list: '[]' }
    const locked = { locked: true, list: '[1]' }
    const params = {
        sender: async () => async (priority) => { out.push(fcmMessage(priority)); return 'sent' },
    }
    await observeFcmPolicy(db, locked, 100)
    await observeFcmPolicy(db, locked, 200)
    assert.equal(db.alarm, undefined)
    await observeFcmPolicy(db, { ...locked, list: '[1,2]' }, 300)
    await deliverFcmPolicy(db, params, 301)
    assert.equal(out[0].message.android.priority, 'HIGH')
    await observeFcmPolicy(db, open, 400)
    await deliverFcmPolicy(db, params, 401)
    await observeFcmPolicy(db, locked, 500)
    await deliverFcmPolicy(db, params, 501)
    assert.deepEqual(out.slice(1), [fcmMessage('HIGH'), fcmMessage('HIGH')])
    assert.deepEqual(out[2], { message: { topic: 'outerlock-lock', data: { type: 'lock_changed', v: '1' }, android: { priority: 'HIGH', ttl: '120s', collapse_key: 'outerlock-lock' } } })
    await observeFcmPolicy(db, locked, 600)
    await deliverFcmPolicy(db, params, 601)
    assert.equal(out.length, 3)
})

test('retry a transient publish and drop jobs that are too old', async () => {
    const db = storage(), deliveries = []
    await observeFcmPolicy(db, { locked: false, list: '[]' }, 100)
    await observeFcmPolicy(db, { locked: true, list: '[1]' }, 102)
    const ports = {
        sender: async () => async (priority) => {
            deliveries.push(priority)
            return deliveries.length === 1 ? 'retry' : 'sent'
        },
    }
    await deliverFcmPolicy(db, ports, 103)
    assert.equal(db.alarm, 2103)
    await deliverFcmPolicy(db, ports, 2103)
    assert.deepEqual(deliveries, ['HIGH', 'HIGH'])
    await observeFcmPolicy(db, { locked: false, list: '[]' }, 2200)
    await deliverFcmPolicy(db, ports, 122200)
    assert.equal(deliveries.length, 2)
})

test('when a newer projection is queued while a delivery is in flight, its job remains scheduled', async () => {
    const db = storage()
    await observeFcmPolicy(db, { locked: false, list: '[]' }, 10)
    await observeFcmPolicy(db, { locked: true, list: '[1]' }, 20)
    let delivered = 0
    const ports = {
        sender: async () => async () => {
            if (++delivered === 1) await observeFcmPolicy(db, { locked: false, list: '[]' }, 30)
            return 'sent'
        },
    }
    await deliverFcmPolicy(db, ports, 21)
    assert.equal(db.alarm, 31)
    await deliverFcmPolicy(db, ports, 31)
    assert.equal(delivered, 2)
})


test('FCM HTTP v1 uses only the approved data, classifies refusals, and backs off on quota', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
    const env = { FCM_SERVICE_ACCOUNT: JSON.stringify({ project_id: 'outerlock-fixture', client_email: 'sender@outerlock-fixture.iam.gserviceaccount.com', private_key: privateKey }) }
    const requests = []
    const responses = [
        Response.json({ token_type: 'Bearer', access_token: 'fixture-oauth', expires_in: 3600 }),
        Response.json({ name: 'fixture' }),
        Response.json({ error: { status: 'NOT_FOUND' } }, { status: 404 }),
        new Response(null, { status: 429, headers: { 'retry-after': '70' } }),
        new Response(null, { status: 503, headers: { 'retry-after': '7' } }),
    ];
    const send = await makeFcmSender(env, async (url, init) => { requests.push({ url, init }); return responses.shift() });
    assert.deepEqual(await send("HIGH"), { result: "sent", status: 200 });
    assert.equal((await send("NORMAL")).result, "rejected");
    assert.deepEqual(await send('NORMAL'), { retryAfterMs: 70000 });
    assert.deepEqual(await send('NORMAL'), { retryAfterMs: 7000 });
    assert.equal(requests[0].url, 'https://oauth2.googleapis.com/token');
    assert.equal(requests[0].init.body.get('grant_type'), 'urn:ietf:params:oauth:grant-type:jwt-bearer');
    const assertion = requests[0].init.body.get('assertion');
    assert.equal(JSON.parse(Buffer.from(assertion.split('.')[1], 'base64url')).scope, 'https://www.googleapis.com/auth/firebase.messaging');
    for (const [i, { url, init }] of requests.slice(1).entries()) {
        assert.equal(url, 'https://fcm.googleapis.com/v1/projects/outerlock-fixture/messages:send');
        assert.equal(init.headers.authorization, 'Bearer fixture-oauth');
        assert.equal(init.redirect, 'error');
        assert.deepEqual(JSON.parse(init.body), fcmMessage(i === 0 ? 'HIGH' : 'NORMAL'));
    }
});
