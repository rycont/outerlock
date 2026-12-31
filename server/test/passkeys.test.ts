import { describe, expect, it } from 'vitest'
import { authenticationOptions, logout, mintEnrolment } from '../src/passkeys.ts'
import { d1 } from './d1.ts'

const env = () => {
    const made = d1()
    made.database.exec(`
CREATE TABLE passkey_enrolments (token TEXT PRIMARY KEY, expires_at INTEGER NOT NULL) STRICT;
CREATE TABLE passkey_credentials (id TEXT PRIMARY KEY, public_key TEXT NOT NULL, counter INTEGER NOT NULL, created_at INTEGER NOT NULL) STRICT;
CREATE TABLE passkey_challenges (challenge TEXT PRIMARY KEY, kind TEXT NOT NULL, expires_at INTEGER NOT NULL) STRICT;
CREATE TABLE passkey_sessions (token TEXT PRIMARY KEY, expires_at INTEGER NOT NULL) STRICT;
`)
    return { env: { DB: made.db } as any, database: made.database }
}

describe('logout', () => {
    it('drops the session and clears the cookie', async () => {
        const { env: bound, database } = env()
        bound.PASSKEY_ORIGIN = 'https://outerlock.example.com'
        database.prepare('INSERT INTO passkey_sessions VALUES (?, ?)').run('S'.repeat(43), Date.now() + 60_000)
        const response = await logout(
            new Request('https://outerlock.rycont.workers.dev/auth/passkeys/logout', {
                method: 'POST',
                headers: { cookie: `__Host-outerlock-session=${'S'.repeat(43)}` },
            }),
            bound,
        )
        expect(response.headers.get('set-cookie')).toContain('Max-Age=0')
        expect(database.prepare('SELECT count(*) AS n FROM passkey_sessions').get()).toEqual({ n: 0 })
    })
})

describe('enrolment', () => {
    it('mints a single-use token that dies after half an hour', async () => {
        const { env: bound, database } = env()
        const response = await mintEnrolment(bound)
        const { registrationToken } = (await response.json()) as any
        expect(registrationToken).toMatch(/^[A-Za-z0-9_-]{43}$/)
        const row = database
            .prepare('SELECT expires_at FROM passkey_enrolments WHERE token = ?')
            .get(registrationToken) as any
        expect(row.expires_at - Date.now()).toBeLessThanOrEqual(30 * 60_000)
        expect(row.expires_at - Date.now()).toBeGreaterThan(29 * 60_000)
    })
})

describe('authentication options', () => {
    it('names the flow the app will send back', async () => {
        const { env: bound, database } = env()
        bound.PASSKEY_ORIGIN = 'https://outerlock.example.com'
        database
            .prepare('INSERT INTO passkey_credentials (id, public_key, counter, created_at) VALUES (?,?,?,?)')
            .run('cred-1', 'AAAA', 0, Date.now())
        const response = await authenticationOptions(bound)
        const cookie = response.headers.get('set-cookie') ?? ''
        const body = (await response.json()) as any
        expect(cookie).toContain('__Host-outerlock-passkey-flow=')
        expect(cookie).toContain('Secure')
        expect(cookie).toContain(body.challenge)
        expect(body.userVerification).toBe('required')
    })
})
