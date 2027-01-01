// A live passkey session is the whole authorization: one person, no roles.
import '@orpc/openapi/extensions/route'
import { ORPCError, os } from '@orpc/server'
import { eq, gt } from 'drizzle-orm'
import { db, type Env } from './db.ts'
import { hasOAuthToken } from './oauth.ts'
import { devices, passkeySessions } from './schema.ts'

export interface ApiContext {
    env: Env
    /** Set by the device middleware when a device secret authenticated the call. */
    deviceId?: string
    ctx: ExecutionContext
    request: Request
    resHeaders?: Headers
    /** Set only by the mail entry point, after it verified the sender. */
    mail?: boolean
}

export const base = os.$context<ApiContext>()

export const refuse = (code: string, error: string): never => {
    throw new ORPCError(code, { data: { error } })
}

const token = (request: Request) =>
    request.headers.get('authorization')?.replace(/^Bearer /i, '') ??
    request.headers
        .get('cookie')
        ?.split(';')
        .map((part) => part.trim())
        .find((part) => part.startsWith('__Host-outerlock-session='))
        ?.slice('__Host-outerlock-session='.length) ??
    null

/** True when the request carries a live owner session or an OAuth token. */
export async function isOwner(request: Request, env: Env) {
    const value = token(request)
    if (!value) return false
    const session = await db(env)
        .select()
        .from(passkeySessions)
        .where(eq(passkeySessions.token, value))
        .get()
    if (session && session.expiresAt > Date.now()) return true
    // A token from /token is the owner's own grant, so it is the owner.
    return hasOAuthToken(request, env)
}

const deviceToken = (request: Request) =>
    request.headers.get('x-outerlock-device') ??
    request.headers.get('authorization')?.replace(/^Bearer /i, '') ??
    null

/**
 * One credential, one set of rights. A live passkey session, an OAuth token and
 * the secret a device carries all authenticate the same person, so what a
 * caller may do never depends on which one it presented. A device holds its own
 * key rather than a password, and that key is as good as the session.
 */
export const auth = base.middleware(async ({ context, next }) => {
    if (context.mail === true) return next({ context })
    const { env, request } = context
    // A request shape check, not a permission: the browser page and every client
    // reach the same origin, and a mutation has to say where it came from.
    if (new URL(request.url).origin !== env.PASSKEY_ORIGIN)
        refuse('NOT_FOUND', 'not_found')
    // A header a page cannot set without a preflight is not a cookie, so a
    // request that carries one has already said where it came from.
    const carriesCredential =
        request.headers.has('Authorization') ||
        request.headers.has('x-outerlock-device')
    if (
        !['GET', 'HEAD'].includes(request.method) &&
        !carriesCredential &&
        request.headers.get('Origin') !== env.PASSKEY_ORIGIN
    )
        refuse('FORBIDDEN', 'not_authorized')
    if (await isOwner(request, env)) return next({ context })
    const secret = deviceToken(request)
    if (secret) {
        const row = await db(env)
            .select()
            .from(devices)
            .where(eq(devices.secret, secret))
            .get()
        if (row) return next({ context: { ...context, deviceId: row.id } })
    }
    context.resHeaders?.set('www-authenticate', 'Bearer')
    return refuse('UNAUTHORIZED', 'not_authorized')
})
