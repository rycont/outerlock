import { passkeyOrigin } from './passkeys.js'

/// A valid passkey session is the whole authorization. There is one person here
/// and no role decides what a session may do.
export const isAuthorized = (request, env) =>
    env.RELAY.get(env.RELAY.idFromName('outerlock-auth-v1')).hasSession(
        request.headers.get('Authorization'),
        request.headers.get('Cookie'),
    )

export async function refuseUnauthenticated(request, env) {
    const out = (error, status, extra = {}) =>
        Response.json(
            { error },
            { status, headers: { 'cache-control': 'no-store', ...extra } },
        )
    const origin = passkeyOrigin(env)?.origin
    if (!env.AUTHORITY || origin !== new URL(request.url).origin)
        return out('not_found', 404)
    // A cookie alone must not authorize a cross-site write.
    if (
        !['GET', 'HEAD'].includes(request.method) &&
        !request.headers.has('Authorization') &&
        request.headers.get('Origin') !== origin
    )
        return out('not_authorized', 403)
    try {
        return (await isAuthorized(request, env))
            ? null
            : out('not_authorized', 401, { 'www-authenticate': 'Bearer' })
    } catch {
        return out('unavailable', 503)
    }
}
