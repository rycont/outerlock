// Passkey login: the only way in. A session is a row in D1 and a cookie.
import {
    generateAuthenticationOptions,
    generateRegistrationOptions,
    verifyAuthenticationResponse,
    verifyRegistrationResponse,
} from '@simplewebauthn/server'
import { eq } from 'drizzle-orm'
import { db, type Env } from './db.ts'
import {
    passkeyChallenges,
    passkeyCredentials,
    passkeyEnrolments,
    passkeySessions,
} from './schema.ts'

const CHALLENGE_TTL = 5 * 60_000
/** An enrolment link is typed in on a phone, so it gets half an hour. */
const ENROLMENT_TTL = 30 * 60_000
const SESSION_TTL = 30 * 24 * 3_600_000
const ORIGIN = (env: Env) => new URL(env.PASSKEY_ORIGIN).origin
const RP_ID = (env: Env) => new URL(env.PASSKEY_ORIGIN).hostname
// The app is not a browser: Android Credential Manager signs over the app's
// signing certificate instead of the https origin. The value is
// base64url(sha256(DER certificate)) for the certificate in
// app/android/apk-signing-cert.pem (50:D3:FC:A1:1F:AE:B1:45:90:08:21:EF:77:01:
// F0:1F:D1:9F:66:2E:4A:40:4B:93:BD:84:24:DE:80:E9:BB:16), which is the same
// certificate assetlinks.json publishes.
const ANDROID_ORIGIN =
    'android:apk-key-hash:UNP8oR-usUWQCCHvdwHwH9GfZi5KQEuTvYQk3oDpuxY'
const EXPECTED_ORIGINS = (env: Env) => [ORIGIN(env), ANDROID_ORIGIN]

const bytes = (value: Uint8Array) =>
    btoa(String.fromCharCode(...value))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '')

const json = (
    body: unknown,
    status = 200,
    headers: Record<string, string> = {},
) =>
    Response.json(body, {
        status,
        headers: { 'cache-control': 'no-store', ...headers },
    })

const fail = (error: string, status = 400) => json({ error }, status)

async function remember(env: Env, challenge: string, kind: string) {
    await db(env)
        .insert(passkeyChallenges)
        .values({ challenge, kind, expiresAt: Date.now() + CHALLENGE_TTL })
}

async function forget(env: Env, challenge: string) {
    const row = await db(env)
        .select()
        .from(passkeyChallenges)
        .where(eq(passkeyChallenges.challenge, challenge))
        .get()
    if (!row || row.expiresAt <= Date.now()) return null
    await db(env)
        .delete(passkeyChallenges)
        .where(eq(passkeyChallenges.challenge, challenge))
    return row
}

/** POST /auth/passkeys/registration-tokens: an owner session mints one. */
export async function mintEnrolment(env: Env) {
    const token = bytes(crypto.getRandomValues(new Uint8Array(32)))
    await db(env)
        .insert(passkeyEnrolments)
        .values({ token, expiresAt: Date.now() + ENROLMENT_TTL })
    return json({ registrationToken: token })
}

export async function registrationOptions(request: Request, env: Env) {
    const { token } = (await request.json()) as { token?: string }
    const enrolment = token
        ? await db(env)
              .select()
              .from(passkeyEnrolments)
              .where(eq(passkeyEnrolments.token, token))
              .get()
        : undefined
    if (!enrolment || enrolment.expiresAt <= Date.now())
        return fail('invalid registration token', 403)
    const existing = await db(env).select().from(passkeyCredentials).all()
    const options = await generateRegistrationOptions({
        rpName: 'outerlock',
        rpID: RP_ID(env),
        userName: 'owner',
        attestationType: 'none',
        excludeCredentials: existing.map((credential) => ({
            id: credential.id,
        })),
        authenticatorSelection: {
            residentKey: 'preferred',
            userVerification: 'preferred',
        },
    })
    await remember(env, options.challenge, 'registration')
    return json(options)
}

export async function registrationVerify(request: Request, env: Env) {
    const { response, token } = (await request.json()) as {
        response?: any
        token?: string
    }
    if (!response) return fail('missing response')
    const enrolment = token
        ? await db(env)
              .select()
              .from(passkeyEnrolments)
              .where(eq(passkeyEnrolments.token, token))
              .get()
        : undefined
    if (!enrolment || enrolment.expiresAt <= Date.now())
        return fail('invalid registration token', 403)
    const pending = await forget(
        env,
        response.response?.clientDataJSON
            ? JSON.parse(
                  atob(
                      response.response.clientDataJSON
                          .replace(/-/g, '+')
                          .replace(/_/g, '/'),
                  ),
              ).challenge
            : '',
    )
    if (!pending || pending.kind !== 'registration')
        return fail('unknown challenge')
    const verification = await verifyRegistrationResponse({
        response,
        expectedChallenge: pending.challenge,
        expectedOrigin: EXPECTED_ORIGINS(env),
        expectedRPID: RP_ID(env),
    })
    if (!verification.verified || !verification.registrationInfo)
        return fail('registration not verified')
    const { credential } = verification.registrationInfo
    await db(env)
        .insert(passkeyCredentials)
        .values({
            id: credential.id,
            publicKey: bytes(credential.publicKey),
            counter: credential.counter,
            createdAt: Date.now(),
            transports: transportsOf(credential.transports)
                ? JSON.stringify(transportsOf(credential.transports))
                : null,
        })
    await db(env)
        .delete(passkeyEnrolments)
        .where(eq(passkeyEnrolments.token, token as string))
    return json({ verified: true })
}

export async function authenticationOptions(env: Env) {
    const existing = await db(env).select().from(passkeyCredentials).all()
    if (!existing.length) return fail('no passkey enrolled', 404)
    const options = await generateAuthenticationOptions({
        rpID: RP_ID(env),
        // A password manager answers only for a transport it can serve, so a row
        // without a stored list is offered as a platform or phone-held passkey.
        allowCredentials: existing.map((credential) => ({
            id: credential.id,
            transports: transportsOf(credential.transports) ?? [
                'internal',
                'hybrid',
            ],
        })),
        // The app refuses an attempt whose options ask for less than a real
        // user check, so the server asks for exactly that.
        userVerification: 'required',
    })
    await remember(env, options.challenge, 'authentication')
    // The app names the flow it started by this cookie and sends it back with
    // the assertion. Without it the app refuses the attempt before it ever asks
    // the phone for a passkey.
    return json(options, 200, {
        'set-cookie': `__Host-outerlock-passkey-flow=${options.challenge}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=300`,
    })
}

export async function authenticationVerify(request: Request, env: Env) {
    // The browser page wraps the assertion as {response: ...}; the phone sends
    // the Credential Manager JSON as it is, which carries its own "response"
    // member. A wrapper has no top-level id, so that is what tells them apart.
    const body = (await request.json()) as { response?: any; id?: unknown }
    const response =
        body.id === undefined &&
        body.response &&
        typeof body.response === 'object'
            ? body.response
            : body
    if (!response || typeof response !== 'object')
        return fail('missing response')
    const client = JSON.parse(
        atob(
            String(response.response?.clientDataJSON ?? '')
                .replace(/-/g, '+')
                .replace(/_/g, '/'),
        ),
    )
    const pending = await forget(env, client.challenge)
    if (!pending || pending.kind !== 'authentication')
        return fail('unknown challenge')
    const credential = await db(env)
        .select()
        .from(passkeyCredentials)
        .where(eq(passkeyCredentials.id, response.id))
        .get()
    if (!credential) return fail('unknown credential', 404)
    const verification = await verifyAuthenticationResponse({
        response,
        expectedChallenge: pending.challenge,
        expectedOrigin: EXPECTED_ORIGINS(env),
        expectedRPID: RP_ID(env),
        credential: {
            id: credential.id,
            publicKey: Uint8Array.from(
                atob(
                    credential.publicKey.replace(/-/g, '+').replace(/_/g, '/'),
                ),
                (character) => character.charCodeAt(0),
            ),
            counter: credential.counter,
        },
    })
    if (!verification.verified) return fail('not verified', 401)
    await db(env)
        .update(passkeyCredentials)
        .set({ counter: verification.authenticationInfo.newCounter })
        .where(eq(passkeyCredentials.id, credential.id))
    const token = bytes(crypto.getRandomValues(new Uint8Array(32)))
    await db(env)
        .insert(passkeySessions)
        .values({ token, expiresAt: Date.now() + SESSION_TTL })
    // The caller proved it holds the passkey, so the session it just minted is
    // its own: the cookie serves a browser, and the body lets a client that has
    // no cookie jar (the browser extension) keep the session itself.
    return json({ verified: true, session: token }, 200, {
        'set-cookie': `__Host-outerlock-session=${token}; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL / 1000)}`,
    })
}

/** POST /auth/passkeys/logout: end this session and clear the cookie. */
export async function logout(request: Request, env: Env) {
    const cookie = request.headers.get('cookie') ?? ''
    const value =
        request.headers.get('authorization')?.replace(/^Bearer /i, '') ??
        cookie
            .split(';')
            .map((part) => part.trim())
            .find((part) => part.startsWith('__Host-outerlock-session='))
            ?.slice('__Host-outerlock-session='.length)
    if (value)
        await db(env)
            .delete(passkeySessions)
            .where(eq(passkeySessions.token, value))
    return json({ ok: true }, 200, {
        'set-cookie':
            '__Host-outerlock-session=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0',
    })
}

/** What the authenticator said it can do, or the pair that covers a platform
 * authenticator and a phone-held one when the row predates the column. */
const transportsOf = (value: unknown): string[] | null => {
    const known = ['usb', 'nfc', 'ble', 'internal', 'hybrid', 'smart-card']
    const list = Array.isArray(value)
        ? value
        : typeof value === 'string' && value
          ? JSON.parse(value)
          : null
    const kept = Array.isArray(list)
        ? list.filter((entry) => known.includes(String(entry)))
        : []
    return kept.length ? kept : null
}

/** The page the desktop opens: it asks this browser for the passkey and hands the
 * answer back to whoever asked, either the app's own URL scheme or, for the
 * browser extension, a page of this site that the extension reads. The request
 * rides in the fragment, so it never reaches this server. The button is not
 * decoration: the passkey provider (a password manager's extension) injects its
 * page script into this document, and a request sent before that script loads
 * finds no provider. */
export const appPage = (
    callback = 'outerlock://auth#response=',
) => `<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>outerlock</title>
<body>
<button id="go" style="font: 15px/1.4 system-ui, sans-serif; padding: 10px 18px">패스키로 로그인</button>
<p id="status" style="font: 14px/1.5 ui-monospace, monospace; white-space: pre-wrap">아래 버튼을 누르면 이 브라우저의 패스키로 로그인합니다.</p>
<script type="module">
const status = document.querySelector('#status')
const go = document.querySelector('#go')
const say = (text) => { status.textContent = text }
const reason = (error) => {
  if (!error) return '알 수 없는 오류'
  return (error.name || 'Error') + ': ' + (error.message || String(error))
}
const fromBase64url = (value) => Uint8Array.from(atob(value.replace(/-/g,'+').replace(/_/g,'/')), (c) => c.charCodeAt(0))
const toBase64url = (buffer) => btoa(String.fromCharCode(...new Uint8Array(buffer))).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'')
// A passkey provider (a password manager's extension) answers by replacing
// navigator.credentials.get in this document. A native-looking function means no
// provider took the page, and the browser's own security-key dialog is all that
// will appear. This is reported, never trusted: the request goes out either way.
const providerPresent = () => {
  try {
    return !/\\[native code\\]/.test(String(navigator.credentials.get))
  } catch (error) {
    return false
  }
}
const describeProvider = () =>
  providerPresent()
    ? '패스키 제공자 감지됨'
    : '패스키 제공자 감지 안 됨 (브라우저 기본 보안키 대화상자만 뜹니다)'
const run = async () => {
  const request = new URLSearchParams(location.hash.slice(1)).get('request')
  if (!request) return '앱에서 다시 시도해 주세요: 요청이 없습니다'
  const decoded = JSON.parse(new TextDecoder().decode(fromBase64url(request)))
  const flow = decoded.flow_id
  if (typeof flow !== 'string' || !/^[A-Za-z0-9_-]{16,128}$/.test(flow)) return '앱에서 다시 시도해 주세요: 흐름 번호가 잘못됐습니다'
  const publicKey = decoded.public_key
  if (!publicKey || typeof publicKey !== 'object') return '앱에서 다시 시도해 주세요: 요청이 비어 있습니다'
  publicKey.challenge = fromBase64url(publicKey.challenge)
  for (const credential of publicKey.allowCredentials ?? []) credential.id = fromBase64url(credential.id)
  const credential = await navigator.credentials.get({ publicKey })
  if (!credential) return '패스키를 받지 못했습니다'
  const assertion = {
    id: credential.id,
    rawId: toBase64url(credential.rawId),
    type: credential.type,
    response: {
      clientDataJSON: toBase64url(credential.response.clientDataJSON),
      authenticatorData: toBase64url(credential.response.authenticatorData),
      signature: toBase64url(credential.response.signature),
      userHandle: credential.response.userHandle ? toBase64url(credential.response.userHandle) : null,
    },
  }
  const answer = toBase64url(new TextEncoder().encode(JSON.stringify({ flow_id: flow, assertion })))
  say('앱으로 돌아가는 중')
  location.replace(${JSON.stringify(callback)} + answer)
  return '앱으로 돌아갔습니다. 창이 열리지 않으면 Outerlock 이 설치되어 있는지 확인해 주세요.'
}
say('아래 버튼을 누르면 이 브라우저의 패스키로 로그인합니다. / ' + describeProvider())
go.onclick = async () => {
  go.disabled = true
  say('패스키를 확인하는 중 / ' + describeProvider())
  try {
    const message = await run()
    if (message) { say(message); go.disabled = false }
  } catch (error) {
    say('패스키 실패 / ' + reason(error))
    console.error(error)
    go.disabled = false
  }
}
</script>
`

/** The page the phone opens to sign in. */
export const page = () => `<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>outerlock</title>
<body>
<button id="login">로그인</button>
<button id="register">등록</button>
<button id="logout">로그아웃</button>
<p id="status" style="font: 14px/1.5 ui-monospace, monospace; white-space: pre-wrap"></p>
<script type="module">
const status = document.querySelector('#status')
const say = (text) => { status.textContent = text }
const reason = (error) => {
  if (!error) return '알 수 없는 오류'
  return (error.name || 'Error') + ': ' + (error.message || String(error))
}
const guard = (label, run) => async () => {
  say(label + ' 중')
  try {
    say(await run())
  } catch (error) {
    say(label + ' 실패 / ' + reason(error))
    console.error(label, error)
  }
}
const failure = async (what, response) => {
  let body = ''
  try { body = await response.text() } catch (error) { body = reason(error) }
  return what + ' HTTP ' + response.status + ' ' + body.slice(0, 200)
}
const fromBase64url = (value) => Uint8Array.from(atob(value.replace(/-/g,'+').replace(/_/g,'/')), (c) => c.charCodeAt(0))
const toBase64url = (buffer) => btoa(String.fromCharCode(...new Uint8Array(buffer))).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'')
document.querySelector('#register').onclick = guard('등록', async () => {
  const token = new URLSearchParams(location.hash.slice(1)).get('token')
  if (!token) return '등록 링크가 필요합니다'
  const optionsResponse = await fetch('/auth/passkeys/register/options', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token }) })
  if (!optionsResponse.ok) return failure('등록 옵션 실패 /', optionsResponse)
  const options = await optionsResponse.json()
  options.challenge = fromBase64url(options.challenge)
  options.user.id = fromBase64url(options.user.id)
  for (const credential of options.excludeCredentials ?? []) credential.id = fromBase64url(credential.id)
  const credential = await navigator.credentials.create({ publicKey: options })
  const body = { token, response: {
    id: credential.id, rawId: toBase64url(credential.rawId), type: credential.type,
    response: {
      clientDataJSON: toBase64url(credential.response.clientDataJSON),
      attestationObject: toBase64url(credential.response.attestationObject),
    },
  } }
  const result = await fetch('/auth/passkeys/register/verify', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  if (!result.ok) return failure('등록 확인 실패 /', result)
  return '등록됨'
})
document.querySelector('#logout').onclick = guard('로그아웃', async () => {
  await fetch('/auth/passkeys/logout', { method: 'POST' })
  return '로그아웃됨'
})
document.querySelector('#login').onclick = guard('로그인', async () => {
  const optionsResponse = await fetch('/auth/passkeys/login/options', { method: 'POST' })
  if (!optionsResponse.ok) return failure('로그인 옵션 실패 /', optionsResponse)
  const options = await optionsResponse.json()
  options.challenge = fromBase64url(options.challenge)
  for (const credential of options.allowCredentials ?? []) credential.id = fromBase64url(credential.id)
  const credential = await navigator.credentials.get({ publicKey: options })
  const body = {
    response: {
      id: credential.id,
      rawId: toBase64url(credential.rawId),
      type: credential.type,
      response: {
        clientDataJSON: toBase64url(credential.response.clientDataJSON),
        authenticatorData: toBase64url(credential.response.authenticatorData),
        signature: toBase64url(credential.response.signature),
        userHandle: credential.response.userHandle ? toBase64url(credential.response.userHandle) : null,
      },
    },
  }
  const result = await fetch('/auth/passkeys/login/verify', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  if (!result.ok) return failure('로그인 확인 실패 /', result)
  // A page that sent the owner here (?return=/authorize?...) gets them back.
  const back = new URLSearchParams(location.search).get('return')
  if (back && back.startsWith('/') && !back.startsWith('//')) {
    location.replace(back)
    return '로그인됨'
  }
  return '로그인됨'
})
</script>
`
