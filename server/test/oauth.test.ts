// The OAuth 2.1 path for /mcp: a client registers itself, the owner approves it
// with the passkey session they already have, and the token it receives opens
// the owner procedures.
import { call } from '@orpc/server'
import { beforeAll, describe, expect, it } from 'vitest'
import { router } from '../src/api.ts'
import worker from '../src/index.ts'
import { authorize, register, token } from '../src/oauth.ts'
import { d1 } from './d1.ts'

const ORIGIN = 'https://outerlock.rycont.workers.dev'
const SESSION = 'S'.repeat(43)

let env: any
let database: import('node:sqlite').DatabaseSync

const context = () => ({
    env,
    ctx: { waitUntil: () => {} } as any,
    request: new Request(`${ORIGIN}/balance`),
})

const pkce = async () => {
    const verifier = 'v'.repeat(64)
    const digest = await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(verifier),
    )
    const challenge = btoa(String.fromCharCode(...new Uint8Array(digest)))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '')
    return { verifier, challenge }
}

const authorizeUrl = (clientId: string, redirect: string, challenge: string) =>
    `${ORIGIN}/authorize?client_id=${encodeURIComponent(clientId)}&redirect_uri=${encodeURIComponent(redirect)}&response_type=code&code_challenge=${challenge}&code_challenge_method=S256&state=abc`

beforeAll(() => {
    const made = d1()
    database = made.database
    env = { DB: made.db, PASSKEY_ORIGIN: ORIGIN }
    database.exec(`
CREATE TABLE entities (name TEXT PRIMARY KEY, kind TEXT NOT NULL, groups TEXT NOT NULL) STRICT;
CREATE TABLE sessions (id TEXT PRIMARY KEY, starts_at INTEGER NOT NULL, ends_at INTEGER NOT NULL,
 closed_at INTEGER, rate REAL NOT NULL, wildcard INTEGER NOT NULL) STRICT;
CREATE TABLE session_targets (session_id TEXT NOT NULL, entity_name TEXT NOT NULL, PRIMARY KEY(session_id, entity_name)) STRICT;
CREATE TABLE ledger (id TEXT PRIMARY KEY, at INTEGER NOT NULL, delta_seconds INTEGER NOT NULL,
 kind TEXT NOT NULL, reason TEXT NOT NULL, operation TEXT UNIQUE) STRICT;
CREATE TABLE passkey_sessions (token TEXT PRIMARY KEY, expires_at INTEGER NOT NULL) STRICT;
CREATE TABLE oauth_clients (id TEXT PRIMARY KEY, name TEXT NOT NULL, redirect_uris TEXT NOT NULL, created_at INTEGER NOT NULL) STRICT;
CREATE TABLE oauth_consents (hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, redirect_uri TEXT NOT NULL,
 challenge TEXT NOT NULL, scope TEXT NOT NULL, state TEXT NOT NULL, expires_at INTEGER NOT NULL) STRICT;
CREATE TABLE oauth_codes (hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, redirect_uri TEXT NOT NULL,
 challenge TEXT NOT NULL, scope TEXT NOT NULL, expires_at INTEGER NOT NULL) STRICT;
CREATE TABLE oauth_tokens (hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, kind TEXT NOT NULL,
 scope TEXT NOT NULL, expires_at INTEGER NOT NULL) STRICT;
INSERT INTO ledger (id, at, delta_seconds, kind, reason) VALUES ('fund', 0, 600, 'deposit', 'fixture');
`)
    database
        .prepare('INSERT INTO passkey_sessions VALUES (?, ?)')
        .run(SESSION, Date.now() + 600_000)
})

describe('registering a client', () => {
    it('registers a client and refuses a redirect that is not https', async () => {
        const good = await register(
            new Request(`${ORIGIN}/register`, {
                method: 'POST',
                body: JSON.stringify({
                    client_name: 'gemini',
                    redirect_uris: ['https://example.com/callback'],
                }),
            }),
            env,
        )
        expect(good.status).toBe(201)
        const body = (await good.json()) as any
        expect(body.client_id).toMatch(/^client-/)
        expect(body.token_endpoint_auth_method).toBe('none')

        const bad = await register(
            new Request(`${ORIGIN}/register`, {
                method: 'POST',
                body: JSON.stringify({ redirect_uris: ['http://evil.example/x'] }),
            }),
            env,
        )
        expect(bad.status).toBe(400)
    })
})

describe('the owner approves with the passkey session', () => {
    const client = async () => {
        const response = await register(
            new Request(`${ORIGIN}/register`, {
                method: 'POST',
                body: JSON.stringify({ redirect_uris: ['https://example.com/cb'] }),
            }),
            env,
        )
        return ((await response.json()) as any).client_id as string
    }

    it('asks for a sign-in when the request carries no session', async () => {
        const { challenge } = await pkce()
        const response = await authorize(
            new Request(authorizeUrl(await client(), 'https://example.com/cb', challenge)),
            env,
        )
        expect(response.status).toBe(200)
        const text = await response.text()
        const href = (text.match(/href="([^"]+)"/) ?? [])[1] ?? ''
        expect(href.startsWith('/auth/passkeys?return=')).toBe(true)
        // The return path comes back with its own separators intact.
        const back = decodeURIComponent(href.slice('/auth/passkeys?return='.length))
        expect(back).toContain('client_id=')
        expect(back).toContain('&redirect_uri=')
        expect(back).not.toContain('&amp;')
    })

    it('issues a code the token endpoint exchanges, and the token reads the ledger', async () => {
        const { verifier, challenge } = await pkce()
        const clientId = await client()
        const approval = await authorize(
            new Request(authorizeUrl(clientId, 'https://example.com/cb', challenge), {
                headers: { cookie: `__Host-outerlock-session=${SESSION}` },
            }),
            env,
        )
        expect(approval.status).toBe(200)
        const page = await approval.text()
        expect(page).toContain('value="allow"')

        // The approval posts the one use token from the form, with no Origin
        // header, which is what Firefox does for a same-origin form POST.
        const consent = (page.match(/name="consent" value="([^"]+)"/) ?? [])[1] ?? ''
        const granted = await authorize(
            new Request(`${ORIGIN}/authorize`, {
                method: 'POST',
                headers: { cookie: `__Host-outerlock-session=${SESSION}` },
                body: new URLSearchParams({
                    client_id: clientId,
                    redirect_uri: 'https://example.com/cb',
                    code_challenge: challenge,
                    code_challenge_method: 'S256',
                    state: 'abc',
                    consent,
                    decision: 'allow',
                }).toString(),
            }),
            env,
        )
        expect(granted.status).toBe(303)
        const location = new URL(granted.headers.get('location') ?? '')
        expect(location.searchParams.get('state')).toBe('abc')
        const code = location.searchParams.get('code') ?? ''
        expect(code.length).toBeGreaterThan(20)

        const exchanged = await token(
            new Request(`${ORIGIN}/token`, {
                method: 'POST',
                body: new URLSearchParams({
                    grant_type: 'authorization_code',
                    code,
                    code_verifier: verifier,
                    client_id: clientId,
                    redirect_uri: 'https://example.com/cb',
                }).toString(),
            }),
            env,
        )
        expect(exchanged.status).toBe(200)
        const grant = (await exchanged.json()) as any
        expect(grant.token_type).toBe('Bearer')
        expect(grant.refresh_token).toBeTruthy()

        // The same code is spent.
        const again = await token(
            new Request(`${ORIGIN}/token`, {
                method: 'POST',
                body: new URLSearchParams({
                    grant_type: 'authorization_code',
                    code,
                    code_verifier: verifier,
                }).toString(),
            }),
            env,
        )
        expect(again.status).toBe(400)

        // The bearer token is the owner: an owner procedure answers with it.
        const context = () => ({
            env,
            ctx: { waitUntil: () => {} } as any,
            request: new Request(`${ORIGIN}/balance`, {
                headers: { authorization: `Bearer ${grant.access_token}` },
            }),
        })
        const balance = await call(router.balanceView, undefined, { context: context() })
        expect(balance.balanceSeconds).toBe(600)
    })

    it('approves whatever Origin the browser sends, because the token is the guard', async () => {
        const { challenge } = await pkce()
        const clientId = await client()
        for (const origin of [undefined, 'null', 'https://executor.sh']) {
            const form = await authorize(
                new Request(authorizeUrl(clientId, 'https://example.com/cb', challenge), {
                    headers: { cookie: `__Host-outerlock-session=${SESSION}` },
                }),
                env,
            )
            const consentToken =
                ((await form.text()).match(/name="consent" value="([^"]+)"/) ?? [])[1] ?? ''
            const posted = await authorize(
                new Request(`${ORIGIN}/authorize`, {
                    method: 'POST',
                    headers: {
                        cookie: `__Host-outerlock-session=${SESSION}`,
                        ...(origin === undefined ? {} : { origin }),
                    },
                    body: new URLSearchParams({
                        client_id: clientId,
                        redirect_uri: 'https://example.com/cb',
                        code_challenge: challenge,
                        code_challenge_method: 'S256',
                        consent: consentToken,
                        decision: 'allow',
                    }).toString(),
                }),
                env,
            )
            expect(posted.status).toBe(303)
        }
        // No token is still no approval.
        const bare = await authorize(
            new Request(`${ORIGIN}/authorize`, {
                method: 'POST',
                headers: { cookie: `__Host-outerlock-session=${SESSION}` },
                body: new URLSearchParams({
                    client_id: clientId,
                    redirect_uri: 'https://example.com/cb',
                    code_challenge: challenge,
                    code_challenge_method: 'S256',
                    decision: 'allow',
                }).toString(),
            }),
            env,
        )
        expect(bare.status).toBe(400)
    })

    it('refuses a verifier that does not match the challenge', async () => {
        const { challenge } = await pkce()
        const clientId = await client()
        const form = await authorize(
            new Request(authorizeUrl(clientId, 'https://example.com/cb', challenge), {
                headers: { cookie: `__Host-outerlock-session=${SESSION}` },
            }),
            env,
        )
        const markup = await form.text()
        const consentToken =
            (markup.match(/name="consent" value="([^"]+)"/) ?? [])[1] ?? ''
        const granted = await authorize(
            new Request(`${ORIGIN}/authorize`, {
                method: 'POST',
                headers: { cookie: `__Host-outerlock-session=${SESSION}` },
                body: new URLSearchParams({
                    client_id: clientId,
                    redirect_uri: 'https://example.com/cb',
                    code_challenge: challenge,
                    code_challenge_method: 'S256',
                    consent: consentToken,
                    decision: 'allow',
                }).toString(),
            }),
            env,
        )
        const code = new URL(granted.headers.get('location') ?? '').searchParams.get('code') ?? ''
        const exchanged = await token(
            new Request(`${ORIGIN}/token`, {
                method: 'POST',
                body: new URLSearchParams({
                    grant_type: 'authorization_code',
                    code,
                    code_verifier: 'w'.repeat(64),
                }).toString(),
            }),
            env,
        )
        expect(exchanged.status).toBe(400)
        expect(((await exchanged.json()) as any).error).toBe('invalid_grant')
    })
})


describe('the MCP endpoint', () => {
    const rpc = (body: unknown, headers: Record<string, string> = {}) =>
        new Request(`${ORIGIN}/mcp`, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                accept: 'application/json, text/event-stream',
                ...headers,
            },
            body: JSON.stringify(body),
        })

    const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as any

    it('answers 401 with the resource metadata when it has no credential', async () => {
        const response = await worker.fetch(
            rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
            env,
            ctx,
        )
        expect(response.status).toBe(401)
        const challenge = response.headers.get('www-authenticate') ?? ''
        expect(challenge).toContain('resource_metadata=')
        expect(challenge).toContain('/.well-known/oauth-protected-resource/mcp')
    })

    it('lists tools with their real input schemas once the owner is known', async () => {
        const response = await worker.fetch(
            rpc(
                { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
                { cookie: `__Host-outerlock-session=${SESSION}` },
            ),
            env,
            ctx,
        )
        expect(response.status).toBe(200)
        const text = await response.text()
        // The handler streams server-sent events; the payload is the data line.
        const payload = text
            .split('\n')
            .filter((line) => line.startsWith('data: '))
            .map((line) => line.slice('data: '.length))
            .pop()
        const body = JSON.parse(payload ?? text)
        const tools = body.result?.tools ?? []
        const names = tools.map((tool: any) => tool.name)
        expect(names).toContain('unlockSet')
        expect(names).toContain('featureSet')
        const unlockSet = tools.find((tool: any) => tool.name === 'unlockSet')
        const properties = unlockSet.inputSchema.properties ?? {}
        expect(Object.keys(properties).sort()).toEqual(['rate', 'targets', 'until'])
        expect(properties.until.description).toContain('Unix ms')
        expect(properties.rate.type).toBe('number')
        expect(properties.targets.type).toBe('array')
        expect(unlockSet.inputSchema.required ?? []).toContain('until')
    })
})
