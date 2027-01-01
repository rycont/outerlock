import { beforeAll, describe, expect, it } from 'vitest'
import { receiveMail } from '../src/mail.ts'
import { d1 } from './d1.ts'

const ORIGIN = 'https://outerlock.rycont.workers.dev'
const ALLOWED = 'owner@example.invalid'
const COMMANDS = 'commands@example.invalid'

let env: any
let database: import('node:sqlite').DatabaseSync
let replies: any[] = []

const mail = (
    body: unknown,
    options: {
        authResults?: string
        from?: string
        to?: string
        date?: string
        messageId?: string
    } = {},
) => {
    const authResults =
        options.authResults ?? 'mx.cloudflare.net; spf=pass; dkim=pass; dmarc=pass'
    const raw = [
        `Authentication-Results: ${authResults}`,
        `From: <${options.from ?? ALLOWED}>`,
        `Date: ${options.date ?? new Date().toUTCString()}`,
        `Message-ID: <${options.messageId ?? 'fixture'}@example.invalid>`,
        'Content-Type: application/json',
        '',
        JSON.stringify(body),
    ].join('\r\n')
    const headers = new Headers({
        from: options.from ?? ALLOWED,
        date: options.date ?? new Date().toUTCString(),
        'message-id': `<${options.messageId ?? 'fixture'}@example.invalid>`,
    })
    return {
        to: options.to ?? COMMANDS,
        from: options.from ?? ALLOWED,
        headers,
        raw: new Response(raw).body as ReadableStream,
        reply: async (reply: unknown) => {
            replies.push(reply)
        },
    } as any
}

const ctx = { waitUntil: () => {} } as any

beforeAll(() => {
    const made = d1()
    database = made.database
    env = {
        DB: made.db,
        PASSKEY_ORIGIN: ORIGIN,
        ALLOWED_FROM: ALLOWED,
        MAIL_COMMAND_TO: COMMANDS,
    }
    database.exec(`
CREATE TABLE entities (name TEXT PRIMARY KEY, kind TEXT NOT NULL, groups TEXT NOT NULL) STRICT;
CREATE TABLE sessions (id TEXT PRIMARY KEY, starts_at INTEGER NOT NULL, ends_at INTEGER NOT NULL,
 closed_at INTEGER, rate REAL NOT NULL, wildcard INTEGER NOT NULL) STRICT;
CREATE TABLE session_targets (session_id TEXT NOT NULL, entity_name TEXT NOT NULL, PRIMARY KEY(session_id, entity_name)) STRICT;
CREATE TABLE ledger (id TEXT PRIMARY KEY, at INTEGER NOT NULL, delta_seconds INTEGER NOT NULL,
 kind TEXT NOT NULL, reason TEXT NOT NULL, operation TEXT UNIQUE) STRICT;
CREATE TABLE devices (id TEXT PRIMARY KEY, platform TEXT NOT NULL, token TEXT NOT NULL, secret TEXT, updated_at INTEGER NOT NULL) STRICT;
CREATE TABLE feature_state (name TEXT PRIMARY KEY, enabled INTEGER NOT NULL, updated_at INTEGER NOT NULL) STRICT;
CREATE TABLE passkey_credentials (id TEXT PRIMARY KEY, public_key TEXT NOT NULL, counter INTEGER NOT NULL, created_at INTEGER NOT NULL, transports TEXT) STRICT;
CREATE TABLE passkey_challenges (challenge TEXT PRIMARY KEY, kind TEXT NOT NULL, expires_at INTEGER NOT NULL) STRICT;
CREATE TABLE passkey_enrolments (token TEXT PRIMARY KEY, expires_at INTEGER NOT NULL) STRICT;
CREATE TABLE passkey_sessions (token TEXT PRIMARY KEY, expires_at INTEGER NOT NULL) STRICT;
CREATE TABLE oauth_clients (id TEXT PRIMARY KEY, name TEXT NOT NULL, redirect_uris TEXT NOT NULL, created_at INTEGER NOT NULL) STRICT;
CREATE TABLE oauth_consents (hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, redirect_uri TEXT NOT NULL,
 challenge TEXT NOT NULL, scope TEXT NOT NULL, state TEXT NOT NULL, expires_at INTEGER NOT NULL) STRICT;
CREATE TABLE oauth_codes (hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, redirect_uri TEXT NOT NULL,
 challenge TEXT NOT NULL, scope TEXT NOT NULL, expires_at INTEGER NOT NULL) STRICT;
CREATE TABLE oauth_tokens (hash TEXT PRIMARY KEY, client_id TEXT NOT NULL, kind TEXT NOT NULL,
 scope TEXT NOT NULL, expires_at INTEGER NOT NULL) STRICT;
INSERT INTO entities VALUES ('x.com','dns','[]');
`)
})

const send = async (message: any) => {
    replies = []
    await receiveMail(message, env, ctx)
    return replies[0]
}

describe('mail', () => {
    it('books one entry when the same message is delivered twice', async () => {
        const body = { command: 'balanceAppend', deltaSeconds: 600, reason: 'anki' }
        const first = JSON.parse(
            (await send(mail(body, { messageId: 'retry-1' }))).text,
        )
        const second = JSON.parse(
            (await send(mail(body, { messageId: 'retry-1' }))).text,
        )
        expect(first.applied).toBe(true)
        expect(second.applied).toBe(false)
        expect(second.balanceSeconds).toBe(first.balanceSeconds)
    })

    it('answers with the procedure result', async () => {
        const reply = await send(mail({ command: 'locked' }))
        expect(reply.from).toBe(COMMANDS)
        expect(JSON.parse(reply.text)).toEqual([
            { name: 'x.com', kind: 'dns', groups: [] },
        ])
    })

    it('refuses a result that did not come from Cloudflare', async () => {
        expect(
            await send(mail({ command: 'locked' }, { authResults: 'mx.example.invalid; dmarc=pass' })),
        ).toBeUndefined()
    })

    it('refuses a failed DMARC', async () => {
        expect(
            await send(mail({ command: 'locked' }, { authResults: 'mx.cloudflare.net; dmarc=fail' })),
        ).toBeUndefined()
    })

    it('refuses a sender that is not the allowed mailbox', async () => {
        expect(
            await send(mail({ command: 'locked' }, { from: 'stranger@example.invalid' })),
        ).toBeUndefined()
    })

    it('refuses mail sent to another address', async () => {
        expect(
            await send(mail({ command: 'locked' }, { to: 'other@example.invalid' })),
        ).toBeUndefined()
    })

    it('refuses a stale message', async () => {
        expect(
            await send(
                mail({ command: 'locked' }, {
                    date: new Date(Date.now() - 30 * 60_000).toUTCString(),
                }),
            ),
        ).toBeUndefined()
    })

    it('answers an unknown procedure with the list there is', async () => {
        const reply = await send(mail({ command: 'status' }))
        const body = JSON.parse(reply.text)
        expect(body.error).toBe('unknown command')
        expect(body.procedures).toContain('unlockSet')
    })
})
