// FCM HTTP v1 with a service account: sign a JWT, trade it for a token, send to
// every registered device. Devices that are gone are dropped.
import { eq } from 'drizzle-orm'
import { db, type Env } from './db.ts'
import { devices } from './schema.ts'

const encoder = new TextEncoder()

const base64url = (bytes: Uint8Array) =>
    btoa(String.fromCharCode(...bytes))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '')

async function accessToken(service: {
    client_email: string
    private_key: string
}) {
    const now = Math.floor(Date.now() / 1000)
    const header = base64url(
        encoder.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })),
    )
    const claim = base64url(
        encoder.encode(
            JSON.stringify({
                iss: service.client_email,
                scope: 'https://www.googleapis.com/auth/firebase.messaging',
                aud: 'https://oauth2.googleapis.com/token',
                iat: now,
                exp: now + 3600,
            }),
        ),
    )
    const pem = service.private_key
        .replace('-----BEGIN PRIVATE KEY-----', '')
        .replace('-----END PRIVATE KEY-----', '')
        .replace(/\s/g, '')
    const key = await crypto.subtle.importKey(
        'pkcs8',
        Uint8Array.from(atob(pem), (character) => character.charCodeAt(0)),
        { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
        false,
        ['sign'],
    )
    const signature = await crypto.subtle.sign(
        'RSASSA-PKCS1-v1_5',
        key,
        encoder.encode(`${header}.${claim}`),
    )
    const response = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
            grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
            assertion: `${header}.${claim}.${base64url(new Uint8Array(signature))}`,
        }),
    })
    if (!response.ok)
        throw new Error(
            `fcm token ${response.status}: ${await response.text()}`,
        )
    const body = (await response.json()) as { access_token: string }
    return body.access_token
}

/** A 3xx means the endpoint refused to answer; it is never followed. */
export const isRefusal = (status: number) => status >= 300 && status < 400

/** Push the lock state now. Called from the request path and the cron. */
export async function send(env: Env, ctx: ExecutionContext) {
    const service = JSON.parse(env.FCM_SERVICE_ACCOUNT ?? '{}')
    if (!service.client_email || !service.private_key) return
    const token = await accessToken(service)
    const rows = await db(env).select().from(devices).all()
    await Promise.all(
        rows.map(async (row) => {
            const response = await fetch(
                `https://fcm.googleapis.com/v1/projects/${service.project_id}/messages:send`,
                {
                    method: 'POST',
                    // The Workers runtime rejects a redirect mode of error outright,
                    // which killed every send before it left the worker. A unit test
                    // can stub fetch and never see that, so this line is the contract.
                    redirect: 'manual',
                    headers: {
                        authorization: `Bearer ${token}`,
                        'content-type': 'application/json',
                    },
                    body: JSON.stringify({
                        message: {
                            token: row.token,
                            data: { kind: 'lock-state' },
                            android: { priority: 'high' },
                        },
                    }),
                },
            )
            if (isRefusal(response.status))
                throw new Error(`fcm send refused with ${response.status}`)
            if (response.status === 404 || response.status === 400) {
                await db(env).delete(devices).where(eq(devices.id, row.id))
                return
            }
            if (!response.ok)
                throw new Error(
                    `fcm send ${response.status}: ${await response.text()}`,
                )
        }),
    )
}
