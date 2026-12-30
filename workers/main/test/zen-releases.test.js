import { test } from 'node:test'
import assert from 'node:assert/strict'
import { handleReleases } from '../src/releases.js'

const old = { versionCode: 10100, versionName: '1.1.0', url: '/releases/zen/outerlock-1.1.0.xpi', sha256: '1b87402a4c6d020c09f3602db341924c14269313cca84dae9c65f49861337e9d', size: 9968 }
const next = { versionCode: 10200, versionName: '1.2.0', url: '/releases/zen/outerlock-1.2.0.xpi', sha256: '8b8dd67a08127ed4737f4ab4ce535ef3305a32073d6886918d249f684009ca35', size: 10313 }
const regex = { versionCode: 10300, versionName: '1.3.0', url: '/releases/zen/outerlock-1.3.0.xpi', sha256: '0c278f6a63fd54a4126bfd02e5ba494421659a4f8231ff8fe4b32b0aee1effc7', size: 10914 }
const call = (path, env) => {
    const url = new URL(path, 'https://outerlock.example')
    return handleReleases(new Request(url), env, url)
}

test('the legacy and explicit version catalogs preserve other platform entries', async () => {
    const android = { ...old, url: '/releases/android/outerlock.apk' }
    const env = { LOCK: { get: async () => JSON.stringify({ zen: old, android }) } }
    const base = await (await call('/releases/manifest', env)).json()
    assert.deepEqual(base, { zen: old, android })
    assert.deepEqual(await (await call('/releases/manifest?zen=1.2.0', env)).json(), { zen: next, android })
    assert.deepEqual(await (await call('/releases/manifest?zen=1.3.0', env)).json(), { zen: regex, android })
    assert.deepEqual(await (await call('/releases/manifest?zen=1.2.0&zen=1.2.0', env)).json(), base)
    assert.deepEqual(await (await call('/releases/manifest?zen=1.3.0&zen=1.3.0', env)).json(), base)
    assert.deepEqual(await (await call('/releases/manifest?zen=9.9.9', env)).json(), base)
})

test('new artifact requires one exact digest before storage; either pin fails closed on tampering', async () => {
    const keys = []
    const sizes = { 'zen/outerlock-1.1.0.xpi': old.size, 'zen/outerlock-1.2.0.xpi': next.size, 'zen/outerlock-1.3.0.xpi': regex.size }
    const env = { RELEASES: { get: async (key) => {
        keys.push(key)
        const size = sizes[key]
        return { size, arrayBuffer: async () => new ArrayBuffer(size) }
    } } }
    for (const path of [next.url, regex.url, `${next.url}?sha256=${old.sha256}`, `${next.url}?sha256=${next.sha256}&sha256=${next.sha256}`, `${regex.url}?sha256=${next.sha256}`, `${regex.url}?sha256=${regex.sha256}&sha256=${regex.sha256}`]) {
        assert.equal((await call(path, env)).status, 404)
    }
    assert.deepEqual(keys, [])
    for (const pin of [old, next, regex]) {
        assert.equal((await call(`${pin.url}?sha256=${pin.sha256}`, env)).status, 503)
    }
    assert.deepEqual(keys, ['zen/outerlock-1.1.0.xpi', 'zen/outerlock-1.2.0.xpi', 'zen/outerlock-1.3.0.xpi'])
})

test('Firefox update feed publishes one fixed HTTPS digest-pinned signed-version descriptor', async () => {
    const expected = '6f3b028d5035f94b038ebc5700ad39ad5a8f3dbbfbd0cd7a3731e57fa043d41f'
    const response = await call('/releases/zen/updates.json', {})
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type'), /^application\/json/)
    assert.equal(response.headers.get('cache-control'), 'no-store')
    const href = 'https://outerlock.rycont.workers.dev/releases/zen/outerlock-1.3.1.xpi?sha256=' + expected
    assert.deepEqual(await response.json(), { addons: { 'outerlock@rycont.dev': { updates: [{
        version: '1.3.1', update_link: href, update_hash: 'sha256:' + expected,
        applications: { gecko: { strict_min_version: '121.0' } },
    }] } } })
    const kv = { LOCK: { get: async () => JSON.stringify({ zen: old }) } }
    const latest = (await (await call('/releases/manifest?zen=latest', kv)).json()).zen
    assert.equal(latest.versionName, '1.3.1')
    assert.equal(latest.sha256, expected)
    assert.deepEqual(await (await call('/releases/manifest?zen=1.3.1', kv)).json(), { zen: latest })
    assert.deepEqual(await (await call('/releases/manifest?zen=latest&zen=1.3.1', kv)).json(), { zen: old })
    const noRead = { RELEASES: { get: async () => assert.fail('invalid requests must not read storage') } }
    const path = '/releases/zen/outerlock-1.3.1.xpi'
    for (const bad of [path, path + '?sha256=invalid', path + '?sha256=' + expected + '&sha256=' + expected, '/releases/zen/outerlock-1.3.2.xpi']) {
        assert.equal((await call(bad, noRead)).status, 404)
    }
    const checkedPath = new URL(href).pathname + new URL(href).search
    assert.equal((await call(checkedPath, {})).status, 503)
    assert.equal((await call(checkedPath, { RELEASES: { get: async () => ({
        size: 10944, arrayBuffer: async () => new ArrayBuffer(10944),
    }) } })).status, 503)
    const authentic = Uint8Array.from(Buffer.from('4f757465726c6f636b20312e332e31206f66666c696e6520666978747572652c206e6f7420616e20657874656e73696f6e0a', 'hex'))
    const source = await import('node:fs/promises').then((fs) => fs.readFile(new URL('../src/releases.js', import.meta.url), 'utf8'))
    const testSource = source.replace(expected, '1c58e7cc8460d88142ed479e96c44b0c7ca4f345c4665f583b21b4d210151138').replace(`size: ${10944},`, `size: ${authentic.length},`)
    const { handleReleases: testHandler } = await import('data:text/javascript;base64,' + Buffer.from(testSource).toString('base64'))
    const installUrl = new URL(path + '?sha256=1c58e7cc8460d88142ed479e96c44b0c7ca4f345c4665f583b21b4d210151138', 'https://outerlock.rycont.workers.dev')
    const install = await testHandler(new Request(installUrl), { RELEASES: { get: async (key) => {
        assert.equal(key, 'zen/outerlock-1.3.1.xpi')
        return { size: authentic.length, arrayBuffer: async () => authentic.buffer }
    } } }, installUrl)
    assert.equal(install.status, 200)
    assert.equal(install.headers.get('content-type'), 'application/x-xpinstall')
    assert.equal(install.headers.get('x-outerlock-verified-sha256'), '1c58e7cc8460d88142ed479e96c44b0c7ca4f345c4665f583b21b4d210151138')
    assert.deepEqual(new Uint8Array(await install.arrayBuffer()), authentic)
})
