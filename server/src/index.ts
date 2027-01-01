import { serveApi } from './api.ts'
import { isOwner } from './auth.ts'
import { releases } from './releases.ts'
import { ASSETLINKS } from './assetlinks.ts'
import { serveMcp } from './mcp.ts'
import {
    authorizationServer,
    authorize,
    hasOAuthToken,
    hasOwnerSession,
    protectedResource,
    register,
    token,
} from './oauth.ts'
import {
    appPage,
    authenticationOptions,
    authenticationVerify,
    logout,
    mintEnrolment,
    page,
    registrationOptions,
    registrationVerify,
} from './passkeys.ts'
import { receiveMail } from './mail.ts'
import { decay, minute, noon } from './crons.ts'
import type { Env } from './db.ts'

export default {
    async fetch(request: Request, env: Env, ctx: ExecutionContext) {
        const answered = await serveApi(request, env, ctx)
        if (answered) return answered
        const url = new URL(request.url)
        const origin = (target: Env) => new URL(target.PASSKEY_ORIGIN).origin
        if (url.pathname === '/.well-known/assetlinks.json') {
            if (new URL(env.PASSKEY_ORIGIN).origin !== url.origin)
                return new Response('not found', { status: 404 })
            return new Response(ASSETLINKS, {
                headers: {
                    'content-type': 'application/json; charset=utf-8',
                    'cache-control': 'public, max-age=300',
                },
            })
        }
        if (url.pathname === '/mcp') {
            // An unauthenticated MCP request answers 401 with the resource
            // metadata, which is what makes a client start the OAuth flow.
            const owner =
                (await hasOwnerSession(request, env)) ||
                (await hasOAuthToken(request, env))
            if (!owner)
                return new Response(JSON.stringify({ error: 'unauthorized' }), {
                    status: 401,
                    headers: {
                        'content-type': 'application/json; charset=utf-8',
                        'cache-control': 'no-store',
                        'www-authenticate': `Bearer resource_metadata="${origin(env)}/.well-known/oauth-protected-resource/mcp", scope="owner"`,
                    },
                })
            return serveMcp(request, env, ctx)
        }
        if (url.pathname === '/.well-known/oauth-authorization-server')
            return Response.json(authorizationServer(env), {
                headers: { 'cache-control': 'no-store' },
            })
        if (
            url.pathname === '/.well-known/oauth-protected-resource' ||
            url.pathname === '/.well-known/oauth-protected-resource/mcp'
        )
            return Response.json(protectedResource(env), {
                headers: { 'cache-control': 'no-store' },
            })
        if (url.pathname === '/.well-known/openid-configuration')
            return Response.json(authorizationServer(env), {
                headers: { 'cache-control': 'no-store' },
            })
        if (url.pathname === '/register') return register(request, env)
        if (url.pathname === '/authorize') return authorize(request, env)
        if (url.pathname === '/token') return token(request, env)
        if (url.pathname.startsWith('/auth/passkeys')) {
            if (
                (url.pathname === '/auth/passkeys/app' ||
                    url.pathname === '/auth/passkeys/extension' ||
                    url.pathname === '/auth/passkeys') &&
                request.method === 'GET'
            )
                return new Response(
                    url.pathname === '/auth/passkeys'
                        ? page()
                        : url.pathname === '/auth/passkeys/extension'
                          ? appPage('/auth/passkeys/extension#response=')
                          : appPage(),
                    {
                        headers: {
                            'content-type': 'text/html; charset=utf-8',
                            'cache-control': 'no-store',
                            'x-content-type-options': 'nosniff',
                            'referrer-policy': 'no-referrer',
                            'permissions-policy':
                                'publickey-credentials-get=(self), publickey-credentials-create=(self)',
                            'content-security-policy':
                                // The passkey provider is a browser extension: it injects
                                // its page script into these documents, and without the
                                // extension schemes that injection is blocked and only the
                                // browser's own security-key dialog is left.
                                // A passkey provider is a browser extension: it injects a
                                // page script and talks to its own background page. The
                                // extension origins are named in script-src (the injected
                                // element) and connect-src (that conversation), and the
                                // WebAuthn features are granted explicitly rather than left
                                // to the default so a provider's policy gate sees a yes.
                                "default-src 'self'; script-src 'unsafe-inline' moz-extension: chrome-extension:; connect-src 'self' moz-extension: chrome-extension:; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'",
                        },
                    },
                )
            if (url.pathname === '/auth/passkeys/registration-tokens')
                return (await isOwner(request, env)) ||
                    (env.ENROL_SECRET &&
                        request.headers.get('authorization') ===
                            `Bearer ${env.ENROL_SECRET}`)
                    ? mintEnrolment(env)
                    : Response.json(
                          { error: 'not_authorized' },
                          {
                              status: 403,
                              headers: { 'cache-control': 'no-store' },
                          },
                      )
            if (url.pathname === '/auth/passkeys/logout')
                return logout(request, env)
            if (url.pathname === '/auth/passkeys/login/options')
                return authenticationOptions(env)
            if (url.pathname === '/auth/passkeys/login/verify')
                return authenticationVerify(request, env)
            if (url.pathname === '/auth/passkeys/register/options')
                return registrationOptions(request, env)
            if (url.pathname === '/auth/passkeys/register/verify')
                return registrationVerify(request, env)
            return new Response('not found', { status: 404 })
        }
        const artifact = await releases(request, env, url)
        if (artifact) return artifact
        return new Response('not found', { status: 404 })
    },
    async email(
        message: ForwardableEmailMessage,
        env: Env,
        ctx: ExecutionContext,
    ) {
        return receiveMail(message, env, ctx)
    },
    async scheduled(
        event: ScheduledController,
        env: Env,
        ctx: ExecutionContext,
    ) {
        if (event.cron === '* * * * *') return minute(env, ctx)
        if (event.cron === '0 3 * * *') return noon(env, ctx)
        if (event.cron === '0 15 * * *') return decay(env)
    },
}
