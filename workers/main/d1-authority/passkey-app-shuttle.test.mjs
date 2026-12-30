import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import test from 'node:test'
import { Miniflare } from 'miniflare'

test('the app shuttle serves the exact separate static page on the passkey origin only', async () => {
    const bundle = resolve('.cloudflare/output/v1/workers/default/bundle')
    const entries = readdirSync(bundle, { recursive: true, withFileTypes: true })
    const modules = Object.fromEntries(
        entries.filter((file) => file.isFile() && file.name.endsWith('.js')).map((file) => {
            const path = resolve(file.parentPath, file.name)
            return [relative(bundle, path), { type: 'esm', contents: readFileSync(path, 'utf8') }]
        }),
    )
    const origin = 'https://fixture.example.invalid'
    const m = new Miniflare({
        workers: [{ config: {
            name: 'shuttle-fixture',
            compatibilityDate: '2026-12-08',
            compatibilityFlags: ['nodejs_compat'],
            env: {
                PASSKEYS_ENABLED: { type: 'text', value: '1' },
                PASSKEY_ORIGIN: { type: 'text', value: origin },
            },
            manifest: { mainModule: 'index.js', modulesRoot: bundle, modules },
        } }],
    })
    try {
        const path = '/auth/passkeys/app'
        const res = await m.dispatchFetch(origin + path)
        assert.equal(res.status, 200)
        assert.equal(res.headers.get('cache-control'), 'no-store')
        assert.equal(res.headers.get('referrer-policy'), 'no-referrer')
        assert.equal(res.headers.get('set-cookie'), null)
        const html = await res.text()
        assert.equal(html, readFileSync(new URL('../static/passkey-app.html', import.meta.url), 'utf8'))
        const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1]
        assert.ok(script)
        const hash = "'sha256-" + createHash('sha256').update(script).digest('base64') + "'"
        assert.ok(html.includes(hash))
        const policy = res.headers.get('content-security-policy')
        assert.ok(policy.includes('script-src ' + hash))
        assert.ok(policy.includes("connect-src 'none'"))
        assert.ok(policy.includes("frame-ancestors 'none'"))
        assert.equal((await m.dispatchFetch(origin + path, { method: 'POST' })).status, 405)
        assert.equal((await m.dispatchFetch('https://other.example.invalid' + path)).status, 404)
        const old = await m.dispatchFetch(origin + '/auth/passkeys')
        assert.equal(old.status, 200)
        assert.doesNotMatch(await old.text(), /devicecode|auth\/clients/)
    } finally {
        await m.dispose()
    }
})
