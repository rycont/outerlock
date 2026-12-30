import { call } from '@orpc/server'
import { WorkerEntrypoint } from 'cloudflare:workers'
import { router, serveApi } from './api.ts'
import { receiveMail } from './mail.js'
import { readMailAccessPrecondition } from '../d1-authority/authority.mjs'
import { sessionMode } from '../d1-authority/current-shadow.mjs'
import { handleReleases } from './releases.js'
import { completeManifestWrite } from './relay.js'
import { lockAuthority } from './lock-state.js'
import { triggerNextdnsSync } from './sync-trigger.js'
import { passkeyOrigin } from './passkeys.js'
import PASSKEY_APP_PAGE from '../static/passkey-app.html?raw'
import {
    PASSKEY_PAGE,
    PASSKEY_STYLE,
    PASSKEY_CLIENT,
    ASSETLINKS_JSON,
} from './passkeys-page.js'

export { Relay } from './relay.js'

const mailContext = (env, ctx) => ({
    env,
    ctx,
    request: new Request('https://outerlock.internal/mail'),
})

// Bound only to the mail worker. This named entrypoint has no public HTTP route.
// Retain the existing RPC names so mail and main can roll forward independently.
export class MailLockEntrypoint extends WorkerEntrypoint {
    async accessPrecondition() {
        if (!this.env.AUTHORITY) return { result: 'unavailable' }
        return readMailAccessPrecondition(
            this.env.AUTHORITY,
            Date.now(),
            sessionMode(this.env),
        )
    }

    async openFromMail(command) {
        try {
            return await call(router.mailAccess, command, {
                context: mailContext(this.env, this.ctx),
            })
        } catch (err) {
            if (
                err instanceof TypeError &&
                String(err.message).includes('does not implement the method')
            ) {
                console.error('mail-release: missing Relay method')
                return { result: 'unavailable', stage: 'relay' }
            }
            throw err
        }
    }

    async setSocialModeFromMail(command) {
        return call(router.mailSocialMode, command, {
            context: mailContext(this.env, this.ctx),
        })
    }

    async creditFromMail(command) {
        return call(router.mailCredit, command, {
            context: mailContext(this.env, this.ctx),
        })
    }

    async lock() {
        return call(router.mailLock, undefined, {
            context: mailContext(this.env, this.ctx),
        })
    }
}

const text = (body, contentType, headers = {}) =>
    new Response(body, {
        headers: {
            'content-type': contentType,
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
            'referrer-policy': 'no-referrer',
            ...headers,
        },
    })

export default {
    async fetch(request, env, ctx) {
        // Every command answers from the router. What is left below is the part
        // of the surface that is not a command: pages, release files and the
        // state stream.
        const answered = await serveApi(request, { env, ctx })
        if (answered) return answered
        const url = new URL(request.url)
        if (url.pathname === '/.well-known/assetlinks.json') {
            if (passkeyOrigin(env)?.origin !== url.origin)
                return new Response('not found', { status: 404 })
            return new Response(ASSETLINKS_JSON, {
                headers: {
                    'content-type': 'application/json; charset=utf-8',
                    'cache-control': 'public, max-age=300',
                },
            })
        }
        if (url.pathname === '/auth/passkeys/app') {
            if (passkeyOrigin(env)?.origin !== url.origin)
                return new Response('not found', { status: 404 })
            if (request.method !== 'GET')
                return new Response(null, {
                    status: 405,
                    headers: { allow: 'GET', 'cache-control': 'no-store' },
                })
            return text(PASSKEY_APP_PAGE, 'text/html; charset=utf-8', {
                'permissions-policy':
                    'publickey-credentials-get=(self), publickey-credentials-create=()',
                'content-security-policy':
                    "default-src 'none'; script-src 'sha256-F+s0+7LAhIqQoo4TntmHgwS3JugRJkFFldOQ8MDJKVc=' moz-extension: chrome-extension:; connect-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
            })
        }
        if (
            url.pathname === '/auth/passkeys' ||
            url.pathname.startsWith('/auth/passkeys/')
        ) {
            if (passkeyOrigin(env)?.origin !== url.origin)
                return new Response('not found', { status: 404 })
            const assets = new Map([
                ['/auth/passkeys', [PASSKEY_PAGE, 'text/html; charset=utf-8']],
                ['/auth/passkeys/style.css', [PASSKEY_STYLE, 'text/css; charset=utf-8']],
                [
                    '/auth/passkeys/client.js',
                    [PASSKEY_CLIENT, 'application/javascript; charset=utf-8'],
                ],
            ])
            const asset = assets.get(url.pathname)
            if (asset && request.method === 'GET')
                return text(asset[0], asset[1], {
                    'content-security-policy':
                        "default-src 'none'; script-src 'self' moz-extension: chrome-extension:; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
                })
            return env.RELAY.get(env.RELAY.idFromName('outerlock-auth-v1')).fetch(
                request,
            )
        }
        const releases = await handleReleases(request, env, url)
        if (releases) return releases
        return new Response('not found', { status: 404 })
    },
    async scheduled(event, env, ctx) {
        if (env.DEVICE_STORAGE_PURGE === '1') {
            for (const name of ['outerlock-auth-v1', 'phone', 'time-bank-v1'])
                ctx.waitUntil(
                    env.RELAY.get(env.RELAY.idFromName(name))
                        .purgeDeviceStorage()
                        .catch(() =>
                            console.error('device storage purge unavailable'),
                        ),
                )
        }
        if (event.cron === '0 15 * * *') {
            const day = new Date(event.scheduledTime + 9 * 3600 * 1e3)
                .toISOString()
                .slice(0, 10)
            await env.RELAY.get(env.RELAY.idFromName('time-bank-v1')).decay(day)
            return
        }
        if (event.cron !== '0 3 * * *') return
        const now = Date.now()
        if (!env.AUTHORITY) return
        const expiresAt =
            Math.floor(now / 86_400_000) * 86_400_000 + (3 * 60 + 20) * 60_000
        // The cron string identifies the trigger; the provider's timestamp is
        // informational only. 03:20 UTC is 12:20 KST on this day.
        try {
            await completeManifestWrite(
                env,
                lockAuthority(env),
                {
                    open: ['*'],
                    reason: 'noon-release',
                    sessionId: null,
                    expiresAt,
                    enteredAt: now,
                },
                {
                    trigger: () =>
                        triggerNextdnsSync(env, (promise) =>
                            ctx.waitUntil(promise),
                        ),
                },
            )
        } catch (error) {
            console.error('Noon unlock failed', error)
        }
    },
    async email(message, env, ctx) {
        return receiveMail(message, env, ctx)
    },
}
