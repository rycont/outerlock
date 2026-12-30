// A live passkey session is the whole authorization: one person, no roles.
import '@orpc/openapi/extensions/route'
import { ORPCError, os } from '@orpc/server'
import { eq, gt } from 'drizzle-orm'
import { db, type Env } from './db.ts'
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

/** True when the request carries a live owner session. */
export async function isOwner(request: Request, env: Env) {
    const value = token(request)
    if (!value) return false
    const session = await db(env)
        .select()
        .from(passkeySessions)
        .where(eq(passkeySessions.token, value))
        .get()
    return Boolean(session && session.expiresAt > Date.now())
}

/** Until when an install that predates the device secret may still read. */
const DEFAULT_READ_GRACE_UNTIL = Date.parse('2027-01-07T00:00:00Z')

const deviceToken = (request: Request) =>
    request.headers.get('x-outerlock-device') ??
    request.headers.get('authorization')?.replace(/^Bearer /i, '') ??
    null

/**
 * A device reads what it must enforce. The device carries its own secret, so
 * the catalog and the lock state are not readable by anyone who finds the URL.
 * The owner session is accepted too, and so is an unauthenticated read until
 * LOCKED_GRACE_UNTIL, so an install that predates the secret keeps working.
 */
export const device = base.middleware(async ({ context, next }) => {
    // The mail entry point already verified the sender.
    if (context.mail === true) return next({ context })
    const { env, request } = context
    if (await isOwner(request, env)) return next({ context })
    const value = deviceToken(request)
    if (value) {
        const row = await db(env)
            .select()
            .from(devices)
            .where(eq(devices.secret, value))
            .get()
        if (row) return next({ context: { ...context, deviceId: row.id } })
        return refuse('UNAUTHORIZED', 'not_authorized')
    }
    // A committed deadline, so no deploy can drop it by forgetting an env var.
    const grace = env.LOCKED_GRACE_UNTIL
        ? Number(env.LOCKED_GRACE_UNTIL)
        : DEFAULT_READ_GRACE_UNTIL
    if (Number.isFinite(grace) && grace > 0 && Date.now() < grace)
        return next({ context })
    return refuse('UNAUTHORIZED', 'not_authorized')
})

export const owner = base.middleware(async ({ context, next }) => {
    if (context.mail === true) return next({ context })
    const { env, request } = context
    if (new URL(request.url).origin !== env.PASSKEY_ORIGIN)
        refuse('NOT_FOUND', 'not_found')
    if (
        !['GET', 'HEAD'].includes(request.method) &&
        !request.headers.has('Authorization') &&
        request.headers.get('Origin') !== env.PASSKEY_ORIGIN
    )
        refuse('FORBIDDEN', 'not_authorized')
    const value = token(request)
    const session = value
        ? await db(env)
              .select()
              .from(passkeySessions)
              .where(eq(passkeySessions.token, value))
              .get()
        : undefined
    if (!session || session.expiresAt <= Date.now()) {
        context.resHeaders?.set('www-authenticate', 'Bearer')
        refuse('UNAUTHORIZED', 'not_authorized')
    }
    return next({ context })
})
