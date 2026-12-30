// Who may call an endpoint. A live passkey session is the whole authorization
// for the owner API: there is one person here, and no role decides what a
// session may do. The mail entry point authenticates the sender itself and then
// calls the same procedures.
import '@orpc/openapi/extensions/route'
import { ORPCError, os } from '@orpc/server'
import { isAuthorized } from './auth-surface.js'
import { passkeyOrigin } from './passkeys.js'

export interface ApiContext {
    env: any
    ctx: any
    request: Request
    resHeaders?: Headers
}

export const base = os.$context<ApiContext>()

/**
 * Every refusal keeps the status and body this API already answered with. The
 * code selects the status (oRPC maps it), the data carries the legacy body.
 */
export const refuse = (code: string, error: string) => {
    throw new ORPCError(code, { data: { error } })
}

export const owner = base.middleware(async ({ context, next }) => {
    const { env, request } = context
    const origin = passkeyOrigin(env)?.origin
    if (!env.AUTHORITY || origin !== new URL(request.url).origin)
        refuse('NOT_FOUND', 'not_found')
    // A cookie alone must not authorize a cross-site write.
    if (
        !['GET', 'HEAD'].includes(request.method) &&
        !request.headers.has('Authorization') &&
        request.headers.get('Origin') !== origin
    )
        refuse('FORBIDDEN', 'not_authorized')
    let allowed
    try {
        allowed = await isAuthorized(request, env)
    } catch {
        refuse('SERVICE_UNAVAILABLE', 'unavailable')
    }
    if (!allowed) {
        context.resHeaders?.set('www-authenticate', 'Bearer')
        refuse('UNAUTHORIZED', 'not_authorized')
    }
    return next({ context })
})

/** The ledger reads answer 403 to everything that is not an owner session. */
export const bank = base.middleware(async ({ context, next }) => {
    const { env, request } = context
    const origin = passkeyOrigin(env)?.origin
    let allowed = false
    try {
        allowed =
            Boolean(env.AUTHORITY) &&
            origin === new URL(request.url).origin &&
            (await isAuthorized(request, env))
    } catch {
        allowed = false
    }
    if (!allowed) refuse('FORBIDDEN', 'not authorized')
    return next({ context })
})

/**
 * A port result that carries its own status ({"status": 409, "error": ...}).
 * Answers with that status and keeps the body the caller already parses.
 */
export const answer = (result: any) => {
    const { status = 200, ...body } = result ?? {}
    if (status >= 400)
        refuse(
            {
                400: 'BAD_REQUEST',
                401: 'UNAUTHORIZED',
                403: 'FORBIDDEN',
                404: 'NOT_FOUND',
                409: 'CONFLICT',
                412: 'PRECONDITION_FAILED',
                428: 'PRECONDITION_REQUIRED',
                503: 'SERVICE_UNAVAILABLE',
            }[status as number] ?? 'INTERNAL_SERVER_ERROR',
            body.error ?? 'unavailable',
        )
    return body
}
