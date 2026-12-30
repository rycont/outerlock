import {
    generateRegistrationOptions,
    generateAuthenticationOptions,
    verifyRegistrationResponse,
    verifyAuthenticationResponse,
} from '@simplewebauthn/server'

const PREFIX = 'passkeys:v1:'
const CHALLENGE_TTL = 120_000
const SESSION_TTL = 30 * 86_400_000
const MAX_CREDENTIALS = 8
const FLOW = '__Host-outerlock-passkey-flow'
const SESSION = '__Host-outerlock-session'
const json = (data, status = 200, headers = {}) =>
    Response.json(data, {
        status,
        headers: { 'cache-control': 'no-store', ...headers },
    })
const deny = () => json({ error: 'not authorized' }, 403)
const noChallenge = () => json({ error: 'invalid or expired challenge' }, 400)
const tokenPattern = /^[A-Za-z0-9_-]{43}$/
const idPattern = /^[A-Za-z0-9_-]{1,1024}$/
const bytes = (length = 32) => crypto.getRandomValues(new Uint8Array(length))
const encode = (right) =>
    btoa(String.fromCharCode(...right))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '')
const opaque = () => encode(bytes())
const hash = async (text) =>
    encode(
        new Uint8Array(
            await crypto.subtle.digest(
                'SHA-256',
                new TextEncoder().encode(text),
            ),
        ),
    )
const cookie = (name, value, ms) =>
    `${name}=${value}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(ms / 1000)}`
function cookieValue(request, name) {
    const matches = (request.headers.get('Cookie') ?? '')
        .split(';')
        .map((value) => value.trim())
        .filter((value) => value.startsWith(`${name}=`))
    if (matches.length !== 1) return null
    const value = matches[0].slice(name.length + 1)
    return tokenPattern.test(value) ? value : null
}
const accountKey = PREFIX + 'account'
// Native Android ceremonies use android:apk-key-hash:<base64url SHA-256 of the
// signing cert> as clientData origin; browsers use the https origin. Accept both.
const ANDROID_CERT_SHA256 =
    '50d3fca11faeb145900821ef7701f01fd19f662e4a404b93bd8424de80e9bb16'
const ANDROID_ORIGIN =
    'android:apk-key-hash:' +
    encode(
        Uint8Array.from(
            ANDROID_CERT_SHA256.match(/../g).map((header) =>
                parseInt(header, 16),
            ),
        ),
    )
const credentialPrefix = PREFIX + 'credential:'
const challengePrefix = PREFIX + 'challenge:'
const sessionPrefix = PREFIX + 'session:'
const regTokenPrefix = PREFIX + 'regtoken:'
const REG_TOKEN_TTL = 10 * 60_000
const enrollPrefix = PREFIX + 'enroll:'
const ENROLL_TTL = 10 * 60_000

export function passkeyOrigin(env) {
    if (env.PASSKEYS_ENABLED !== '1' || !env.PASSKEY_ORIGIN) return null
    try {
        const url = new URL(env.PASSKEY_ORIGIN)
        return url.protocol === 'https:' && url.origin === env.PASSKEY_ORIGIN
            ? url
            : null
    } catch {
        return null
    }
}

// Owner calls from apps and the browser use this one passkey session, sent as the
// session cookie or as `Authorization: Bearer <session value>`.
export async function passkeyIdentity(request, storage, now = Date.now()) {
    const bearer = request.headers
        .get('Authorization')
        ?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1]
    const value = bearer ?? cookieValue(request, SESSION)
    if (!value) return null
    const session = await storage.get(sessionPrefix + (await hash(value)))
    return session?.expiresAt > now
        ? {
              authentication: 'passkey',
              channel: 'human',
              scopes: ['identity', 'read', 'write'],
          }
        : null
}

async function parseBody(request) {
    const reader = request.body?.getReader()
    if (!reader) throw Error('body required')
    const pieces = []
    let size = 0
    try {
        for (;;) {
            const { value, done } = await reader.read()
            if (done) break
            size += value.length
            if (size > 16_384) {
                await reader.cancel()
                throw Error('body too big')
            }
            pieces.push(value)
        }
        const raw = new Uint8Array(size)
        let offset = 0
        for (const piece of pieces) {
            raw.set(piece, offset)
            offset += piece.length
        }
        const body = JSON.parse(
            new TextDecoder('utf-8', { fatal: true }).decode(raw),
        )
        if (!body || typeof body !== 'object' || Array.isArray(body))
            throw Error('invalid body')
        return body
    } finally {
        reader.releaseLock()
    }
}

async function putBounded(storage, prefix, key, record, now, max) {
    return storage.transaction(async (tx) => {
        const all = await tx.list({ prefix, limit: max + 1 })
        const expired = [...all]
            .filter(([, value]) => value.expiresAt <= now)
            .map(([key]) => key)
        if (expired.length) await tx.delete(expired)
        if (all.size - expired.length >= max) return false
        await tx.put(key, record)
        return true
    })
}

export async function passkeyApi(
    request,
    env,
    storage,
    { now = Date.now } = {},
) {
    const origin = passkeyOrigin(env),
        url = new URL(request.url)
    if (!origin || url.origin !== origin.origin)
        return json({ error: 'not found' }, 404)
    const path = url.pathname
    if (path === '/auth/passkeys/session' && request.method === 'GET') {
        return json({
            identity: await passkeyIdentity(request, storage, now()),
        })
    }
    // A signed-in owner may create a one-use registration link.
    if (
        path === '/auth/passkeys/registration-tokens' &&
        request.method === 'POST'
    ) {
        if (
            request.headers.get('Origin') !== origin.origin ||
            request.headers.get('Sec-Fetch-Site') === 'cross-site' ||
            !(await passkeyIdentity(request, storage, now()))
        )
            return deny()
        const token = opaque()
        const target = now()
        if (
            !(await putBounded(
                storage,
                regTokenPrefix,
                regTokenPrefix + (await hash(token)),
                { expiresAt: target + REG_TOKEN_TTL },
                target,
                8,
            ))
        )
            return json({ error: 'too many pending tokens' }, 429, {
                'retry-after': '60',
            })
        return json({
            registrationToken: token,
            expiresAt: target + REG_TOKEN_TTL,
        })
    }
    if (
        path === '/auth/passkeys/enrollment-requests' &&
        request.method === 'POST'
    ) {
        let body
        try {
            body = await parseBody(request)
        } catch {
            return json({ error: 'invalid body' }, 400)
        }
        if (
            typeof body.requestId !== 'string' ||
            !tokenPattern.test(body.requestId) ||
            typeof body.requestSecret !== 'string' ||
            !tokenPattern.test(body.requestSecret)
        )
            return json({ error: 'invalid request' }, 400)
        const target = now()
        const rec = {
            secretHash: await hash(body.requestSecret),
            expiresAt: target + ENROLL_TTL,
            token: null,
        }
        if (
            !(await putBounded(
                storage,
                enrollPrefix,
                enrollPrefix + (await hash(body.requestId)),
                rec,
                target,
                8,
            ))
        )
            return json({ error: 'too many pending requests' }, 429, {
                'retry-after': '60',
            })
        return json({ ok: true, expiresAt: rec.expiresAt })
    }
    if (
        path === '/auth/passkeys/enrollment-requests/poll' &&
        request.method === 'POST'
    ) {
        let body
        try {
            body = await parseBody(request)
        } catch {
            return json({ error: 'invalid body' }, 400)
        }
        if (
            typeof body.requestId !== 'string' ||
            !tokenPattern.test(body.requestId) ||
            typeof body.requestSecret !== 'string' ||
            !tokenPattern.test(body.requestSecret)
        )
            return json({ error: 'invalid request' }, 400)
        const key = enrollPrefix + (await hash(body.requestId))
        const rec = await storage.get(key)
        if (!rec) return json({ error: 'not found' }, 404)
        if (rec.expiresAt <= now()) {
            await storage.delete(key)
            return json({ error: 'enrollment request expired' }, 410)
        }
        if (rec.secretHash !== (await hash(body.requestSecret))) return deny()
        if (!rec.token) return json({ status: 'pending' })
        await storage.delete(key)
        return json({ registrationToken: rec.token })
    }
    if (
        path === '/auth/passkeys/enrollment-approvals' &&
        request.method === 'POST'
    ) {
        if (
            request.headers.get('Origin') !== origin.origin ||
            request.headers.get('Sec-Fetch-Site') === 'cross-site' ||
            !(await passkeyIdentity(request, storage, now()))
        )
            return deny()
        let body
        try {
            body = await parseBody(request)
        } catch {
            return json({ error: 'invalid body' }, 400)
        }
        let key
        if (
            typeof body.requestId === 'string' &&
            tokenPattern.test(body.requestId)
        ) {
            key = enrollPrefix + (await hash(body.requestId))
        } else {
            const t0 = now()
            const live = [
                ...(await storage.list({ prefix: enrollPrefix, limit: 8 })),
            ].filter(([, value]) => value.expiresAt > t0 && !value.token)
            if (live.length !== 1)
                return json(
                    {
                        error: live.length
                            ? 'multiple pending requests; specify requestId'
                            : 'no such pending request',
                    },
                    404,
                )
            key = live[0][0]
        }
        const token = opaque()
        const target = now()
        const ok = await storage.transaction(async (tx) => {
            const rec = await tx.get(key)
            if (!rec || rec.expiresAt <= target || rec.token) return false
            await tx.put(key, { ...rec, token })
            return true
        })
        if (!ok) return json({ error: 'no such pending request' }, 404)
        if (
            !(await putBounded(
                storage,
                regTokenPrefix,
                regTokenPrefix + (await hash(token)),
                { expiresAt: target + REG_TOKEN_TTL },
                target,
                8,
            ))
        ) {
            await storage.delete(key)
            return json({ error: 'too many pending tokens' }, 429, {
                'retry-after': '60',
            })
        }
        return json({ ok: true, expiresAt: target + REG_TOKEN_TTL })
    }
    if (request.method !== 'POST') return json({ error: 'not found' }, 404)
    if (
        request.headers.get('Origin') !== origin.origin ||
        request.headers.get('Sec-Fetch-Site') === 'cross-site'
    )
        return deny()
    if (path === '/auth/passkeys/logout') {
        const value = cookieValue(request, SESSION)
        if (value) await storage.delete(sessionPrefix + (await hash(value)))
        return json({ ok: true }, 200, { 'set-cookie': cookie(SESSION, '', 0) })
    }
    if (path === '/auth/passkeys/credentials/delete') {
        if (!(await passkeyIdentity(request, storage, now()))) return deny()
        if (
            request.headers.get('Content-Type')?.split(';')[0].trim() !==
            'application/json'
        )
            return json({ error: 'JSON required' }, 415)
        let del
        try {
            del = await parseBody(request)
        } catch {
            return json({ error: 'invalid body' }, 400)
        }
        if (typeof del.id !== 'string' || !idPattern.test(del.id))
            return json({ error: 'invalid credential id' }, 400)
        await storage.delete(credentialPrefix + del.id)
        return json({ ok: true })
    }
    const op = path.match(
        /^\/auth\/passkeys\/(register|login)\/(options|verify)$/,
    )
    if (!op) return json({ error: 'not found' }, 404)
    const [, kind, step] = op
    let regBody = null,
        regTokenKey = null
    if (kind === 'register') {
        if (
            request.headers.get('Content-Type')?.split(';')[0].trim() !==
            'application/json'
        )
            return json({ error: 'JSON required' }, 415)
        try {
            regBody = await parseBody(request)
        } catch {
            return json({ error: 'invalid body' }, 400)
        }
        if (!(await passkeyIdentity(request, storage, now()))) {
            const token =
                typeof regBody.registrationToken === 'string' &&
                tokenPattern.test(regBody.registrationToken)
                    ? regBody.registrationToken
                    : null
            const rec = token
                ? await storage.get(regTokenPrefix + (await hash(token)))
                : null
            if (!rec || rec.expiresAt <= now()) return deny()
            regTokenKey = regTokenPrefix + (await hash(token))
        }
    }
    if (step === 'options') {
        const list = await storage.list({
            prefix: credentialPrefix,
            limit: MAX_CREDENTIALS,
        })
        if (kind === 'register' && list.size >= MAX_CREDENTIALS)
            return json({ error: 'credential limit reached' }, 409)
        if (kind === 'login' && !list.size)
            return json({ error: 'no passkey enrolled' }, 409)
        let account
        if (kind === 'register')
            account = await storage.transaction(async (tx) => {
                let left = await tx.get(accountKey)
                if (!left) {
                    left = { id: bytes() }
                    await tx.put(accountKey, left)
                }
                return left
            })
        // Bitwarden's extension steps aside unless an entry declares the internal
        // transport, and then the browser shows its security-key prompt instead
        // (bitwarden/clients#21991). Declare internal, plus whatever the
        // authenticator reported at registration.
        const ids = [...list.values()].map((config) => ({
            id: config.id,
            transports:
                Array.isArray(config.transports) && config.transports.length
                    ? config.transports.includes('internal')
                        ? config.transports
                        : ['internal', ...config.transports]
                    : ['internal', 'hybrid'],
        }))
        const options =
            kind === 'register'
                ? await generateRegistrationOptions({
                      rpName: 'Outerlock',
                      rpID: origin.hostname,
                      userID: account.id,
                      userName: 'outerlock-owner',
                      userDisplayName: 'Outerlock owner',
                      attestationType: 'none',
                      timeout: CHALLENGE_TTL,
                      authenticatorSelection: {
                          residentKey: 'required',
                          userVerification: 'required',
                      },
                      excludeCredentials: ids,
                      supportedAlgorithmIDs: [-7, -257],
                  })
                : await generateAuthenticationOptions({
                      rpID: origin.hostname,
                      timeout: CHALLENGE_TTL,
                      userVerification: 'required',
                      allowCredentials: ids,
                  })
        const flow = opaque()
        const target = now()
        const key = challengePrefix + (await hash(flow))
        if (
            !(await putBounded(
                storage,
                challengePrefix,
                key,
                {
                    kind,
                    challenge: options.challenge,
                    expiresAt: target + CHALLENGE_TTL,
                },
                target,
                128,
            ))
        ) {
            return json({ error: 'too many pending requests' }, 429, {
                'retry-after': '120',
            })
        }
        return json(options, 200, {
            'set-cookie': cookie(FLOW, flow, CHALLENGE_TTL),
        })
    }
    if (
        request.headers.get('Content-Type')?.split(';')[0].trim() !==
        'application/json'
    )
        return json({ error: 'JSON required' }, 415)
    const flow = cookieValue(request, FLOW)
    if (!flow) return noChallenge()
    const key = challengePrefix + (await hash(flow))
    const pending = await storage.transaction(async (tx) => {
        const pending = await tx.get(key)
        if (!pending || pending.kind !== kind || pending.expiresAt <= now())
            return null
        await tx.delete(key)
        return pending
    })
    if (!pending) return noChallenge()
    const expectedOrigins = [origin.origin, ANDROID_ORIGIN]
    const options = {
        expectedChallenge: pending.challenge,
        expectedOrigin: expectedOrigins,
        expectedRPID: origin.hostname,
        requireUserVerification: true,
    }
    let response = regBody
    if (!response) {
        try {
            response = await parseBody(request)
        } catch {
            return json({ error: 'invalid credential response' }, 400)
        }
    }
    if (typeof response.id !== 'string' || !idPattern.test(response.id))
        return json({ error: 'invalid credential response' }, 400)
    if (kind === 'register') {
        let info
        try {
            const result = await verifyRegistrationResponse({
                ...options,
                response,
                supportedAlgorithmIDs: [-7, -257],
            })
            if (result.verified) info = result.registrationInfo
        } catch {}
        if (!info || info.credential.id !== response.id)
            return json({ error: 'passkey registration failed' }, 400)
        const inserted = await storage.transaction(async (tx) => {
            const key = credentialPrefix + info.credential.id
            if (
                (await tx.get(key)) ||
                (
                    await tx.list({
                        prefix: credentialPrefix,
                        limit: MAX_CREDENTIALS,
                    })
                ).size >= MAX_CREDENTIALS
            )
                return false
            await tx.put(key, {
                id: info.credential.id,
                publicKey: info.credential.publicKey,
                counter: info.credential.counter,
                transports: Array.isArray(info.credential.transports)
                    ? info.credential.transports
                    : [],
            })
            return true
        })
        if (inserted && regTokenKey) await storage.delete(regTokenKey)
        return inserted
            ? json({ ok: true, id: info.credential.id }, 200, {
                  'set-cookie': cookie(FLOW, '', 0),
              })
            : json(
                  { error: 'credential already enrolled or limit reached' },
                  409,
              )
    }
    const credKey = credentialPrefix + response.id
    const cred = await storage.get(credKey)
    if (!cred) return deny()
    const userHandle = response.response?.userHandle
    if (userHandle != null) {
        const account = await storage.get(accountKey)
        if (!account || userHandle !== encode(account.id)) return deny()
    }
    let result
    try {
        result = await verifyAuthenticationResponse({
            ...options,
            response,
            credential: cred,
        })
    } catch {
        return deny()
    }
    if (!result.verified) return deny()
    const session = opaque()
    const target2 = now()
    const sessionKey = sessionPrefix + (await hash(session))
    const old = cookieValue(request, SESSION)
    const oldKey = old ? sessionPrefix + (await hash(old)) : null
    const committed = await storage.transaction(async (tx) => {
        const current = await tx.get(credKey)
        if (!current || current.counter !== cred.counter) return false
        const existing = await tx.list({ prefix: sessionPrefix, limit: 33 })
        const gone = [...existing]
            .filter(
                ([key, value]) => value.expiresAt <= target2 || key === oldKey,
            )
            .map(([key]) => key)
        if (existing.size - gone.length >= 32) return false
        if (gone.length) await tx.delete(gone)
        await tx.put({
            [credKey]: {
                ...current,
                counter: result.authenticationInfo.newCounter,
            },
            [sessionKey]: {
                expiresAt: target2 + SESSION_TTL,
            },
        })
        return true
    })
    if (!committed)
        return json({ error: 'sign-in could not be saved; try again' }, 409)
    const headers = new Headers()
    headers.append('set-cookie', cookie(SESSION, session, SESSION_TTL))
    headers.append('set-cookie', cookie(FLOW, '', 0))
    headers.set('cache-control', 'no-store')
    return Response.json({ ok: true }, { headers })
}
