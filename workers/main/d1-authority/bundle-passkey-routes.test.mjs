// 패스키 페이지와 로그인 경로는 워커가 직접 origin을 검사한 뒤 Relay로 넘긴다.
// 그 검사에서 쓰는 이름이 번들에 없으면(예: import가 빠진 passkeyOrigin) 모든
// /auth/passkeys/* 요청이 500이 된다. 실제로 그렇게 배포된 적이 있으므로,
// 번들을 그대로 띄워 그 경로가 응답하는지 확인한다.
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync, readdirSync } from 'node:fs'
import { relative, resolve } from 'node:path'
import { Miniflare } from 'miniflare'

const origin = 'https://outerlock.rycont.workers.dev'

test('the built bundle serves the passkey page instead of throwing', async () => {
    const bundle = resolve('.cloudflare/output/v1/workers/default/bundle')
    const cfg = JSON.parse(
        readFileSync('.cloudflare/output/v1/workers/default/worker.config.json'),
    )
    const modules = Object.fromEntries(
        readdirSync(bundle, { recursive: true, withFileTypes: true })
            .filter((f) => f.isFile() && f.name.endsWith('.js'))
            .map((f) => {
                const p = resolve(f.parentPath, f.name)
                return [relative(bundle, p), { type: 'esm', contents: readFileSync(p, 'utf8') }]
            }),
    )
    const env = Object.fromEntries(
        Object.entries(cfg.env ?? {})
            .filter(([k, v]) => v.type !== 'worker' && k !== 'SYNC_URL')
            .map(([k, v]) => [k, v.type === 'secret' ? { type: 'text', value: 'fixture-' + k } : v]),
    )
    const m = new Miniflare({
        workers: [
            {
                config: {
                    name: 'outerlock',
                    compatibilityDate: cfg.compatibilityDate,
                    compatibilityFlags: cfg.compatibilityFlags,
                    env,
                    exports: cfg.exports,
                    manifest: { mainModule: 'index.js', modulesRoot: bundle, modules },
                },
            },
        ],
    })
    try {
        const page = await m.dispatchFetch(origin + '/auth/passkeys/app')
        assert.equal(page.status, 200, await page.clone().text())
        assert.match(page.headers.get('content-type') ?? '', /text\/html/)
        const shell = await m.dispatchFetch(origin + '/auth/passkeys')
        assert.equal(shell.status, 200, await shell.clone().text())
        // 로그인 시작 경로도 같은 검사를 지난다. 자격 증명이 없으니 401/400이지 500이 아니다.
        const login = await m.dispatchFetch(origin + '/auth/passkeys/login/options', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: '{}',
        })
        assert.notEqual(login.status, 500, await login.clone().text())
    } finally {
        await m.dispose()
    }
})
