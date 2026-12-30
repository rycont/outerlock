import { sessionMode } from '../d1-authority/current-shadow.mjs'
import { handleSocialOff } from './social-mode.js'
import { handleSessionUnlock } from './unlock-actions.js'
import { handleFeatureState } from './feature-state-route.js'
import { handleBalance } from './balance-route.js'
import { handleUnlock } from './unlock-route.js'
import { handleDevice } from './device-route.js'
import { creditFromMail } from '../d1-authority/mail-credit.mjs'
import {
    readLockedProjection,
    readOpenTargetsProjection,
} from '../d1-authority/locked-projection.mjs'
import { ledgerSummary, syncPolicyProjection } from '../d1-authority/compat.mjs'
import {
    readAccessWritePrecondition,
    readMailAccessPrecondition,
} from '../d1-authority/authority.mjs'
import { WorkerEntrypoint } from 'cloudflare:workers'
import { handleLock, lockTag } from './lock-actions.js'
import { runMailLock } from './mail-lock.js'
import { runMainCommand } from './main-commands.js'
import { isAuthorized, refuseUnauthenticated } from './auth-surface.js'
// passkeyOrigin은 이 파일에서 직접 쓴다(패스키 경로의 origin 검사).
// import가 빠지면 번들에 전역 참조로 남아 그 경로가 전부 500이 된다.
import { passkeyOrigin } from './passkeys.js'
import PASSKEY_APP_PAGE from '../static/passkey-app.html?raw'
import {
    PASSKEY_PAGE,
    PASSKEY_STYLE,
    PASSKEY_CLIENT,
    ASSETLINKS_JSON,
} from './passkeys-page.js'
import { completeManifestWrite, FCM_OUTBOX } from './relay.js'
import { triggerNextdnsSync } from './sync-trigger.js'
import { lockAuthority, readManifestState } from './lock-state.js'
import {
    getBlocklist,
    inventoryIds,
    BlocklistUnavailableError,
} from './blocklist.js'
const blocklistDown = (error) =>
    error instanceof BlocklistUnavailableError
        ? Response.json(
              { error: 'blocklist_unavailable' },
              { status: 503, headers: { 'cache-control': 'no-store' } },
          )
        : null
import { effectiveOpen, isFullOpen } from './manifest.js'

async function manifestInventory(env) {
    const list = await getBlocklist(env)
    return { list, ids: inventoryIds(list) }
}
// Public read shape: the stored manifest with its effective open set (expiry and
// catalog validity already applied), so every client fails toward locked the same way.
async function manifestResponse(env) {
    if (env.AUTHORITY)
        return { ...(await readManifestState(env)), ts: Date.now() }
    let hinted = null
    try {
        hinted = await lockAuthority(env).readManifestHint()
    } catch (error) {
        console.error('manifest hint read failed; KV fallback', error.message)
    }
    const stored = hinted ?? (await readManifestState(env))
    if (!stored)
        return {
            schema: 1,
            revision: 0,
            open: [],
            reason: 'locked',
            sessionId: null,
            expiresAt: null,
            enteredAt: 0,
            ts: Date.now(),
        }
    const { ids } = await manifestInventory(env)
    return { ...stored, open: effectiveOpen(stored, ids), ts: Date.now() }
}
import { handleReleases } from './releases.js'

export { Relay } from './relay.js'

function commandsFor(env, ctx) {
    const ports = {
        authority: () => lockAuthority(env),
        mailCredit: (command) => creditFromMail(env.AUTHORITY, command),
        mailCoursework: () => {
            const relay = env.RELAY
            return relay
                .get(relay.idFromName('time-bank-v1'))
                .coursework8244409()
        },
        mailLock: async () => {
            const stored = await manifestResponse(env)
            return runMailLock({
                stored,
                commit: (manifest) =>
                    completeManifestWrite(env, lockAuthority(env), manifest, {
                        record: (result) =>
                            ctx.waitUntil(recordLastSet(env, result)),
                        trigger: () =>
                            triggerNextdnsSync(env, (promise) =>
                                ctx.waitUntil(promise),
                            ),
                    }),
            })
        },
    }
    return (ingress, kind, payload) =>
        runMainCommand(ports, ingress, kind, payload)
}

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
            return await commandsFor(this.env, this.ctx)(
                'mail',
                'access',
                command,
            )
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
        return commandsFor(this.env, this.ctx)('mail', 'social-mode', command)
    }

    async creditFromMail(command) {
        return commandsFor(this.env, this.ctx)('mail', 'credit', command)
    }

    async coursework8244409() {
        return commandsFor(this.env, this.ctx)('mail', 'coursework')
    }

    async lock() {
        return commandsFor(this.env, this.ctx)('mail', 'lock')
    }
}

// 마지막 /set의 측정값(구간별 ms, 호출 수, 실패 여부). 잠금 상태와 별개의 KV 키이며 원인 판정이 아니라 측정 기록이다.
// 단일 KV 키 덮어쓰기이고 waitUntil로 비동기 기록하므로 "요청 순서상 마지막"이 아니라 "기록이 마지막으로 끝난 것"이 남는다(최선 노력).
// 실패 기록에는 임의 예외 문구를 남기지 않는다: 단계(stage)와 HTTP 상태만.
async function recordLastSet(env, record) {
    try {
        await env.LOCK.put('last_set', JSON.stringify(record))
    } catch {}
}

const authorizedRoutes = new Set([
    '/api/lock',
    '/api/unlock',
    '/api/open-targets',
    '/api/social-mode/off',
])
export default {
    async fetch(request0, env, ctx) {
        const authUrl = new URL(request0.url)
        // Whether the push path is wired at all: a boolean, no secret. Without the
        // service account every lock change is published and nothing is sent.
        if (authUrl.pathname === '/push/status' && request0.method === 'GET') {
            const status = { configured: Boolean(env.FCM_SERVICE_ACCOUNT) }
            if (status.configured) {
                try {
                    const queue = env.RELAY.get(
                        env.RELAY.idFromName(FCM_OUTBOX),
                    )
                    const response = await queue.fetch(
                        'https://outerlock.internal/push/state',
                    )
                    Object.assign(status, await response.json())
                } catch (error) {
                    status.error = String(error).slice(0, 200)
                }
            }
            return Response.json(status, {
                headers: { 'cache-control': 'no-store' },
            })
        }
        if (authUrl.pathname === '/api/social-mode') {
            if (request0.method !== 'GET')
                return new Response(null, {
                    status: 405,
                    headers: { Allow: 'GET' },
                })
            const enabled = await commandsFor(env, ctx)(
                'public-read',
                'social-enabled',
            )
            return Response.json(
                { enabled },
                { headers: { 'cache-control': 'no-store' } },
            )
        }
        if (
            authUrl.pathname === '/feature-state' ||
            authUrl.pathname.startsWith('/feature-state/')
        ) {
            const refused = await refuseUnauthenticated(request0, env)
            if (refused) return refused
            try {
                return await handleFeatureState(
                    request0,
                    authUrl,
                    env,
                    commandsFor(env, ctx),
                )
            } catch {
                return Response.json(
                    { error: 'unavailable' },
                    { status: 503, headers: { 'cache-control': 'no-store' } },
                )
            }
        }
        if (authUrl.pathname === '/unlock') {
            const refused = await refuseUnauthenticated(request0, env)
            if (refused) return refused
            try {
                return await handleUnlock(request0, env, commandsFor(env, ctx))
            } catch {
                return Response.json(
                    { error: 'unavailable' },
                    { status: 503, headers: { 'cache-control': 'no-store' } },
                )
            }
        }
        if (authUrl.pathname === '/balance' || authUrl.pathname === '/device') {
            const refused = await refuseUnauthenticated(request0, env)
            if (refused) return refused
            try {
                return authUrl.pathname === '/balance'
                    ? await handleBalance(request0, env)
                    : await handleDevice(request0, authUrl, env)
            } catch {
                return Response.json(
                    { error: 'unavailable' },
                    { status: 503, headers: { 'cache-control': 'no-store' } },
                )
            }
        }
        if (authorizedRoutes.has(authUrl.pathname)) {
            const refused = await refuseUnauthenticated(request0, env)
            if (refused) return refused
            const run = commandsFor(env, ctx)
            try {
                switch (authUrl.pathname) {
                    case '/api/lock':
                        return await handleLock(request0, {
                            read: async () => {
                                const snapshot =
                                    await readAccessWritePrecondition(
                                        env.AUTHORITY,
                                        Date.now(),
                                        sessionMode(env),
                                    )
                                return snapshot.result === 'ready'
                                    ? lockTag(snapshot.ifCurrent)
                                    : null
                            },
                            close: (tag) =>
                                lockAuthority(env).applyOwnerLock(tag),
                        })
                    case '/api/unlock':
                        return await handleSessionUnlock(request0, {
                            read: () => run('session', 'unlock-terms'),
                            run: (cmd) => run('session', 'unlock', cmd),
                        })
                    case '/api/social-mode/off':
                        return await handleSocialOff(request0, {
                            run: () => run('session', 'social-disable'),
                        })
                    default:
                        if (request0.method !== 'GET')
                            return new Response(null, {
                                status: 405,
                                headers: { allow: 'GET' },
                            })
                        return Response.json(
                            await readOpenTargetsProjection(
                                env.AUTHORITY,
                                Date.now(),
                                sessionMode(env),
                            ),
                            { headers: { 'cache-control': 'no-store' } },
                        )
                }
            } catch {
                return Response.json(
                    { error: 'unavailable' },
                    { status: 503, headers: { 'cache-control': 'no-store' } },
                )
            }
        }
        if (authUrl.pathname === '/locked/changes') {
            if (request0.method !== 'GET')
                return new Response(null, {
                    status: 405,
                    headers: { Allow: 'GET' },
                })
            if (
                !(request0.headers.get('Accept') ?? '').includes(
                    'text/event-stream',
                )
            )
                return new Response('event stream only', { status: 400 })
            return env.RELAY.get(env.RELAY.idFromName('phone')).fetch(
                new Request('https://outerlock.internal/locked/changes'),
            )
        }
        if (authUrl.pathname === '/.well-known/assetlinks.json') {
            if (passkeyOrigin(env)?.origin !== authUrl.origin)
                return new Response('not found', { status: 404 })
            return new Response(ASSETLINKS_JSON, {
                headers: {
                    'content-type': 'application/json; charset=utf-8',
                    'cache-control': 'public, max-age=300',
                },
            })
        }
        if (authUrl.pathname === '/auth/passkeys/app') {
            if (passkeyOrigin(env)?.origin !== authUrl.origin)
                return new Response('not found', { status: 404 })
            if (request0.method !== 'GET')
                return new Response(null, {
                    status: 405,
                    headers: { allow: 'GET', 'cache-control': 'no-store' },
                })
            return new Response(PASSKEY_APP_PAGE, {
                headers: {
                    'content-type': 'text/html; charset=utf-8',
                    'cache-control': 'no-store',
                    'x-content-type-options': 'nosniff',
                    'referrer-policy': 'no-referrer',
                    'permissions-policy':
                        'publickey-credentials-get=(self), publickey-credentials-create=()',
                    'content-security-policy':
                        "default-src 'none'; script-src 'sha256-F+s0+7LAhIqQoo4TntmHgwS3JugRJkFFldOQ8MDJKVc=' moz-extension: chrome-extension:; connect-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
                },
            })
        }
        if (
            authUrl.pathname === '/auth/passkeys' ||
            authUrl.pathname.startsWith('/auth/passkeys/')
        ) {
            if (passkeyOrigin(env)?.origin !== authUrl.origin)
                return new Response('not found', { status: 404 })
            const assets = new Map([
                ['/auth/passkeys', [PASSKEY_PAGE, 'text/html; charset=utf-8']],
                [
                    '/auth/passkeys/style.css',
                    [PASSKEY_STYLE, 'text/css; charset=utf-8'],
                ],
                [
                    '/auth/passkeys/client.js',
                    [PASSKEY_CLIENT, 'application/javascript; charset=utf-8'],
                ],
            ])
            const asset = assets.get(authUrl.pathname)
            if (asset && request0.method === 'GET')
                return new Response(asset[0], {
                    headers: {
                        'content-type': asset[1],
                        'cache-control': 'no-store',
                        'x-content-type-options': 'nosniff',
                        'referrer-policy': 'no-referrer',
                        'content-security-policy':
                            "default-src 'none'; script-src 'self' moz-extension: chrome-extension:; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
                    },
                })
            return env.RELAY.get(
                env.RELAY.idFromName('outerlock-auth-v1'),
            ).fetch(request0)
        }
        if (
            env.AUTHORITY &&
            request0.method === 'GET' &&
            authUrl.pathname === '/bank/summary' &&
            passkeyOrigin(env)?.origin === authUrl.origin
        ) {
            const headers = {
                'cache-control': 'no-store',
                vary: 'Authorization, Cookie',
            }
            if (!(await isAuthorized(request0, env)))
                return Response.json(
                    { error: 'not authorized' },
                    { status: 403, headers },
                )
            return Response.json(await ledgerSummary(env.AUTHORITY), {
                headers,
            })
        }
        // D1 bank reads are never transformed from legacy static credentials.
        if (
            env.AUTHORITY &&
            (authUrl.pathname === '/bank/summary' ||
                authUrl.pathname === '/bank/transactions')
        ) {
            return Response.json(
                { error: 'not authorized' },
                { status: 403, headers: { 'cache-control': 'no-store' } },
            )
        }
        const url = authUrl
        const releases = await handleReleases(request0, env, url)
        if (releases) return releases
        if (
            url.pathname === '/locked' &&
            request0.method === 'GET' &&
            env.AUTHORITY
        ) {
            try {
                return Response.json(
                    await readLockedProjection(
                        env.AUTHORITY,
                        Date.now(),
                        sessionMode(env),
                    ),
                    { headers: { 'cache-control': 'no-store' } },
                )
            } catch {
                return Response.json(
                    { error: 'state unavailable' },
                    { status: 503, headers: { 'cache-control': 'no-store' } },
                )
            }
        }
        if (url.pathname === '/lock' && request0.method === 'GET') {
            try {
                const manifest = env.AUTHORITY
                    ? await syncPolicyProjection(
                          env.AUTHORITY,
                          Date.now(),
                          sessionMode(env),
                      )
                    : await manifestResponse(env)
                const now = Date.now()
                return Response.json(
                    {
                        locked: !isFullOpen(manifest.open),
                        remainingMs:
                            manifest.expiresAt === null
                                ? null
                                : Math.max(0, manifest.expiresAt - now),
                        ts: now,
                    },
                    { headers: { 'cache-control': 'no-store' } },
                )
            } catch (error) {
                const response = blocklistDown(error)
                if (response) return response
                throw error
            }
        }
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
        // The cron string identifies the trigger; the provider's timestamp
        // is informational only. 03:20 UTC is 12:20 KST on this day.
        // The writer treats an already-expired opening as a no-op.
        const expiresAt =
            Math.floor(now / 86_400_000) * 86_400_000 + (3 * 60 + 20) * 60_000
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
}
