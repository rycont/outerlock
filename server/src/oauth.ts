// OAuth 2.1 with dynamic client registration, so an outside MCP client (a
// Gemini connector, an IDE) can sign in the way it expects: it registers
// itself, the owner approves it on a page with the passkey they already have,
// and it receives a bearer token. The token carries the owner's rights; the
// passkey session keeps working beside it.
import { eq } from 'drizzle-orm'
import { db, type Env } from './db.ts'
import {
    oauthClients,
    oauthCodes,
    oauthConsents,
    oauthTokens,
    passkeySessions,
} from './schema.ts'

const ACCESS_TTL = 60 * 60 * 1000
const REFRESH_TTL = 30 * 24 * 60 * 60 * 1000
const CODE_TTL = 5 * 60 * 1000
const SCOPE = 'owner'
const SESSION_COOKIE = '__Host-outerlock-session='

const random = (size: number) => {
    const bytes = crypto.getRandomValues(new Uint8Array(size))
    return btoa(String.fromCharCode(...bytes))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '')
}

const sha256 = async (value: string) => {
    const digest = await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(value),
    )
    return [...new Uint8Array(digest)]
        .map((byte) => byte.toString(16).padStart(2, '0'))
        .join('')
}

const sha256url = async (value: string) => {
    const digest = await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(value),
    )
    return btoa(String.fromCharCode(...new Uint8Array(digest)))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '')
}

const json = (body: unknown, status = 200) =>
    Response.json(body, {
        status,
        headers: {
            'cache-control': 'no-store',
            'access-control-allow-origin': '*',
        },
    })

const preflight = () =>
    new Response(null, {
        status: 204,
        headers: {
            'access-control-allow-origin': '*',
            'access-control-allow-methods': 'POST, OPTIONS',
            'access-control-allow-headers': 'content-type, authorization',
            'access-control-max-age': '86400',
        },
    })

const fail = (error: string, description: string, status = 400) =>
    json({ error, error_description: description }, status)

/** The origin every URL here is built from. */
const origin = (env: Env) => new URL(env.PASSKEY_ORIGIN).origin

export const authorizationServer = (env: Env) => ({
    issuer: origin(env),
    authorization_endpoint: `${origin(env)}/authorize`,
    token_endpoint: `${origin(env)}/token`,
    registration_endpoint: `${origin(env)}/register`,
    scopes_supported: [SCOPE],
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none'],
    code_challenge_methods_supported: ['S256'],
    service_documentation: `${origin(env)}/`,
})

export const protectedResource = (env: Env) => ({
    resource: `${origin(env)}/mcp`,
    authorization_servers: [origin(env)],
    scopes_supported: [SCOPE],
    bearer_methods_supported: ['header'],
    resource_documentation: `${origin(env)}/`,
})

/** True when the request carries a live passkey session. */
export async function hasOwnerSession(request: Request, env: Env) {
    const header = request.headers.get('authorization') ?? ''
    const cookie = request.headers.get('cookie') ?? ''
    const value = header.startsWith('Bearer ')
        ? header.slice('Bearer '.length)
        : (cookie
              .split(';')
              .map((part) => part.trim())
              .find((part) => part.startsWith(SESSION_COOKIE))
              ?.slice(SESSION_COOKIE.length) ?? null)
    if (!value) return false
    const session = await db(env)
        .select()
        .from(passkeySessions)
        .where(eq(passkeySessions.token, value))
        .get()
    return Boolean(session && session.expiresAt > Date.now())
}

/** True when the bearer token is a live OAuth access token. */
export async function hasOAuthToken(request: Request, env: Env) {
    const header = request.headers.get('authorization') ?? ''
    if (!header.startsWith('Bearer ')) return false
    const token = header.slice('Bearer '.length).trim()
    if (!token) return false
    const row = await db(env)
        .select()
        .from(oauthTokens)
        .where(eq(oauthTokens.hash, await sha256(token)))
        .get()
    return Boolean(row && row.kind === 'access' && row.expiresAt > Date.now())
}

const html = (body: string) =>
    new Response(body, {
        headers: {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
            'x-content-type-options': 'nosniff',
            'referrer-policy': 'no-referrer',
            'content-security-policy':
                "default-src 'none'; script-src 'unsafe-inline'; connect-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
        },
    })

const escape = (value: string) =>
    value.replace(
        /[&<>"']/g,
        (character) =>
            ({
                '&': '&amp;',
                '<': '&lt;',
                '>': '&gt;',
                '"': '&quot;',
                "'": '&#39;',
            })[character] ?? character,
    )

/** POST /register: RFC 7591 dynamic client registration. */
export async function register(request: Request, env: Env) {
    if (request.method === 'OPTIONS') return preflight()
    if (request.method !== 'POST')
        return fail('invalid_request', 'POST only', 405)
    let body: any
    try {
        body = await request.json()
    } catch {
        return fail('invalid_client_metadata', 'body must be JSON')
    }
    const redirects = Array.isArray(body?.redirect_uris)
        ? body.redirect_uris.filter(
              (value: unknown): value is string =>
                  typeof value === 'string' &&
                  /^(https:\/\/|http:\/\/localhost(:|\/|$)|http:\/\/127\.0\.0\.1(:|\/|$))/.test(
                      value,
                  ),
          )
        : []
    if (redirects.length === 0)
        return fail(
            'invalid_redirect_uri',
            'redirect_uris must hold https URLs',
        )
    const id = `client-${random(18)}`
    const name =
        typeof body.client_name === 'string' && body.client_name.length > 0
            ? body.client_name.slice(0, 120)
            : 'mcp client'
    await db(env).insert(oauthClients).values({
        id,
        name,
        redirectUris: redirects,
        createdAt: Date.now(),
    })
    return json(
        {
            client_id: id,
            client_id_issued_at: Math.floor(Date.now() / 1000),
            client_name: name,
            redirect_uris: redirects,
            grant_types: ['authorization_code', 'refresh_token'],
            response_types: ['code'],
            token_endpoint_auth_method: 'none',
            scope: SCOPE,
        },
        201,
    )
}

/** The parameters an authorize request must carry, or the error it breaks. */
const authorizationRequest = (params: URLSearchParams) => {
    const clientId = params.get('client_id') ?? ''
    const redirectUri = params.get('redirect_uri') ?? ''
    const challenge = params.get('code_challenge') ?? ''
    const method = params.get('code_challenge_method') ?? ''
    const state = params.get('state') ?? ''
    if (!clientId) return { error: 'client_id is required' }
    if (!redirectUri) return { error: 'redirect_uri is required' }
    if (!challenge || method !== 'S256')
        return { error: 'PKCE with S256 is required' }
    if ((params.get('response_type') ?? 'code') !== 'code')
        return { error: 'response_type must be code' }
    return { clientId, redirectUri, challenge, state }
}

const clientFor = async (env: Env, id: string) =>
    db(env).select().from(oauthClients).where(eq(oauthClients.id, id)).get()

/** GET/POST /authorize: the owner approves with the passkey they signed in with. */
export async function authorize(request: Request, env: Env) {
    const url = new URL(request.url)
    const params =
        request.method === 'POST'
            ? new URLSearchParams(await request.text())
            : url.searchParams
    const parsed = authorizationRequest(params)
    if ('error' in parsed)
        return fail('invalid_request', parsed.error ?? 'invalid request')
    const { clientId, redirectUri, challenge, state } = parsed
    const client = await clientFor(env, clientId)
    if (!client || !client.redirectUris.includes(redirectUri))
        return fail('invalid_request', 'unknown client or redirect_uri')

    const approved = await hasOwnerSession(request, env)
    // Browsers differ on sending Origin for a same-origin form POST (Firefox
    // often omits it), so a missing one is normal; a wrong one is not.
    const presentedOrigin = request.headers.get('origin')
    if (approved && presentedOrigin !== null && presentedOrigin !== origin(env))
        return fail('invalid_request', 'cross-origin approval', 403)

    // The approval form carries the request in the store, not in the markup: a
    // single use token is the only thing the browser has to send back.
    const consent = random(32)
    await db(env)
        .insert(oauthConsents)
        .values({
            hash: await sha256(consent),
            clientId,
            redirectUri,
            challenge,
            scope: SCOPE,
            state,
            expiresAt: Date.now() + CODE_TTL,
        })
    const fields = [
        `<input type="hidden" name="client_id" value="${escape(clientId)}">`,
        `<input type="hidden" name="redirect_uri" value="${escape(redirectUri)}">`,
        `<input type="hidden" name="code_challenge" value="${escape(challenge)}">`,
        '<input type="hidden" name="code_challenge_method" value="S256">',
        state.length > 0
            ? `<input type="hidden" name="state" value="${escape(state)}">`
            : '',
        `<input type="hidden" name="consent" value="${escape(consent)}">`,
    ]
        .filter((field) => field.length > 0)
        .join('\n')

    if (!approved) {
        // The return path keeps its own separators; it is URL-encoded once for
        // the link, never HTML-escaped first, or the browser comes back with
        // &amp; where & belongs and the authorize request is malformed.
        const back = `${url.pathname}${url.search}`
        return html(`<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>outerlock</title>
<body style="font: 16px/1.6 system-ui, sans-serif; max-width: 32rem; margin: 4rem auto; padding: 0 1rem">
<h1 style="font-size: 1.25rem">${escape(client.name)}이(가) 접근을 요청했어요</h1>
<p>허용하려면 먼저 패스키로 로그인해 주세요.</p>
<p><a href="/auth/passkeys?return=${escape(encodeURIComponent(back))}">패스키로 로그인</a></p>
</body>`)
    }

    if (request.method === 'POST') {
        // The form carries one use-only consent token; the request fields are
        // whatever was stored with it. A browser that sends no Origin still
        // works, and a tampered form cannot change the client or the redirect.
        const presented = params.get('consent') ?? ''
        const consent = presented
            ? await db(env)
                  .select()
                  .from(oauthConsents)
                  .where(eq(oauthConsents.hash, await sha256(presented)))
                  .get()
            : undefined
        if (!consent || consent.expiresAt <= Date.now())
            return fail('invalid_request', 'unknown or expired approval')
        await db(env)
            .delete(oauthConsents)
            .where(eq(oauthConsents.hash, consent.hash))
        if (
            consent.clientId !== clientId ||
            consent.redirectUri !== redirectUri ||
            consent.challenge !== challenge
        )
            return fail(
                'invalid_request',
                'approval does not match the request',
            )
        const decision = params.get('decision')
        if (decision !== 'allow') {
            const denied = new URL(redirectUri)
            denied.searchParams.set('error', 'access_denied')
            if (state) denied.searchParams.set('state', state)
            return new Response(null, {
                status: 303,
                headers: {
                    location: denied.toString(),
                    'cache-control': 'no-store',
                },
            })
        }
        const code = random(32)
        await db(env)
            .insert(oauthCodes)
            .values({
                hash: await sha256(code),
                clientId,
                redirectUri,
                challenge,
                scope: SCOPE,
                expiresAt: Date.now() + CODE_TTL,
            })
        const back = new URL(redirectUri)
        back.searchParams.set('code', code)
        if (state) back.searchParams.set('state', state)
        return new Response(null, {
            status: 303,
            headers: { location: back.toString(), 'cache-control': 'no-store' },
        })
    }

    return html(`<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>outerlock</title>
<body style="font: 16px/1.6 system-ui, sans-serif; max-width: 32rem; margin: 4rem auto; padding: 0 1rem">
<h1 style="font-size: 1.25rem">${escape(client.name)}이(가) 접근을 요청했어요</h1>
<p>이 클라이언트는 자물쇠의 모든 조작(상태, 해제, 원장)을 소유자 권한으로 할 수 있게 됩니다.</p>
<form method="post">
${fields}
<button name="decision" value="allow" style="padding: 0.6rem 1.2rem">허용</button>
<button name="decision" value="deny" style="padding: 0.6rem 1.2rem">거부</button>
</form>
</body>`)
}

/** POST /token: authorization_code with PKCE, or a rotating refresh token. */
export async function token(request: Request, env: Env) {
    if (request.method === 'OPTIONS') return preflight()
    if (request.method !== 'POST')
        return fail('invalid_request', 'POST only', 405)
    const form = new URLSearchParams(await request.text())
    const grant = form.get('grant_type') ?? ''
    const store = db(env)

    if (grant === 'authorization_code') {
        const code = form.get('code') ?? ''
        const verifier = form.get('code_verifier') ?? ''
        const clientId = form.get('client_id') ?? ''
        const redirectUri = form.get('redirect_uri') ?? ''
        if (!code || !verifier)
            return fail(
                'invalid_request',
                'code and code_verifier are required',
            )
        const row = await store
            .select()
            .from(oauthCodes)
            .where(eq(oauthCodes.hash, await sha256(code)))
            .get()
        if (!row || row.expiresAt <= Date.now())
            return fail('invalid_grant', 'unknown or expired code')
        await store.delete(oauthCodes).where(eq(oauthCodes.hash, row.hash))
        if (clientId && clientId !== row.clientId)
            return fail('invalid_grant', 'code belongs to another client')
        if (redirectUri && redirectUri !== row.redirectUri)
            return fail('invalid_grant', 'redirect_uri does not match')
        if ((await sha256url(verifier)) !== row.challenge)
            return fail('invalid_grant', 'code_verifier does not match')
        return issue(env, row.clientId, row.scope)
    }

    if (grant === 'refresh_token') {
        const value = form.get('refresh_token') ?? ''
        if (!value) return fail('invalid_request', 'refresh_token is required')
        const row = await store
            .select()
            .from(oauthTokens)
            .where(eq(oauthTokens.hash, await sha256(value)))
            .get()
        if (!row || row.kind !== 'refresh' || row.expiresAt <= Date.now())
            return fail('invalid_grant', 'unknown or expired refresh token')
        // Rotate: one refresh token is good for one exchange.
        await store.delete(oauthTokens).where(eq(oauthTokens.hash, row.hash))
        return issue(env, row.clientId, row.scope)
    }

    return fail(
        'unsupported_grant_type',
        `grant_type ${grant} is not supported`,
    )
}

const issue = async (env: Env, clientId: string, scope: string) => {
    const access = random(32)
    const refresh = random(32)
    const now = Date.now()
    await db(env)
        .insert(oauthTokens)
        .values([
            {
                hash: await sha256(access),
                clientId,
                kind: 'access',
                scope,
                expiresAt: now + ACCESS_TTL,
            },
            {
                hash: await sha256(refresh),
                clientId,
                kind: 'refresh',
                scope,
                expiresAt: now + REFRESH_TTL,
            },
        ])
    return json({
        access_token: access,
        token_type: 'Bearer',
        expires_in: Math.floor(ACCESS_TTL / 1000),
        refresh_token: refresh,
        scope,
    })
}
