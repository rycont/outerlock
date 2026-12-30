// What the authentication surface must keep doing while the owner role is
// removed. A valid session authorizes the owner routes; nothing else does, and
// public reads stay public.
import assert from 'node:assert/strict'
import test from 'node:test'
import { passkeyIdentity } from '../src/passkeys.js'
import { refuseUnauthenticated } from '../src/auth-surface.js'

const ORIGIN = 'https://outerlock.example'
const TOKEN = 'a'.repeat(43)

const request = (init = {}) => new Request(`${ORIGIN}/unlock`, init)
const bearer = () => request({ headers: { Authorization: `Bearer ${TOKEN}` } })

// The passkey store answers with whatever session the test hands it.
const storage = (session) => ({ get: async () => session })
const live = (extra = {}) => ({ expiresAt: Date.now() + 60_000, ...extra })

test('a valid session identifies the caller without a role value', async () => {
    // Sessions stored before the role was dropped carry subject: 'owner'.
    const before = await passkeyIdentity(bearer(), storage(live({ subject: 'owner' })))
    assert.ok(before, 'a stored session still authorizes')
    // Sessions stored after it carries no subject at all.
    const after = await passkeyIdentity(bearer(), storage(live()))
    assert.ok(after, 'a session without a subject authorizes')
    assert.equal(after.authentication, 'passkey')
})

test('no credentials and stale sessions authorize nothing', async () => {
    assert.equal(await passkeyIdentity(request(), storage(live())), null)
    assert.equal(
        await passkeyIdentity(bearer(), storage({ expiresAt: Date.now() - 1 })),
        null,
    )
    assert.equal(await passkeyIdentity(bearer(), storage(null)), null)
})

const env = ({ authorized = false, authority = true } = {}) => ({
    AUTHORITY: authority ? {} : undefined,
    PASSKEYS_ENABLED: '1',
    PASSKEY_ORIGIN: ORIGIN,
    RELAY: {
        idFromName: () => 'auth',
        get: () => ({ hasSession: async () => authorized }),
    },
})

test('an unauthenticated call to an owner route is refused', async () => {
    const refused = await refuseUnauthenticated(request(), env())
    assert.equal(refused?.status, 401)
    assert.equal(refused.headers.get('www-authenticate'), 'Bearer')
})

test('a valid session passes the owner gate', async () => {
    assert.equal(await refuseUnauthenticated(bearer(), env({ authorized: true })), null)
})

test('a cookie alone cannot authorize a cross-site write', async () => {
    const crossSite = request({
        method: 'POST',
        headers: { Cookie: '__Host-outerlock-session=' + TOKEN },
    })
    const refused = await refuseUnauthenticated(crossSite, env({ authorized: true }))
    assert.equal(refused?.status, 403)
})

test('another origin cannot reach the owner routes at all', async () => {
    const elsewhere = new Request('https://elsewhere.example/unlock')
    const refused = await refuseUnauthenticated(elsewhere, env({ authorized: true }))
    assert.equal(refused?.status, 404)
})
