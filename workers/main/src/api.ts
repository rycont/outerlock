// The HTTP surface. Every endpoint is one file in ./endpoints, collected here
// into one router that the REST adapter serves and the mail entry point calls
// directly. Nothing here decides who may call what; each endpoint applies the
// middleware it needs.
import { OpenAPIHandler } from '@orpc/openapi/fetch'
import { COMMON_ERROR_STATUSES, ORPCError } from '@orpc/server'
import { ResponseHeadersPlugin } from '@orpc/server/plugins'

const modules = import.meta.glob('./endpoints/*.ts', { eager: true }) as Record<
    string,
    Record<string, unknown>
>

/** The router: the endpoint file name is the procedure name. */
export const router: Record<string, any> = {}
for (const [path, module] of Object.entries(modules)) {
    const name = path.slice('./endpoints/'.length).replace(/\.ts$/, '')
    const procedure = module[name]
    if (!procedure) throw new Error(`${path} must export ${name}`)
    router[name] = procedure
}

// Failures keep the body this API already answered with ({"error": ...}) and
// nothing in this surface is cacheable.
const legacyFailure = async (options: any) => {
    let response
    try {
        response = await options.next(options)
    } catch (error) {
        if (!(error instanceof ORPCError)) throw error
        const headers: Record<string, string> = {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
        }
        for (const [name, value] of options.context.resHeaders ?? [])
            headers[name] = value
        const data = error.data as { error?: unknown } | undefined
        const code =
            typeof data?.error === 'string'
                ? data.error
                : error.code === 'BAD_REQUEST'
                  ? 'invalid_request'
                  : error.code.toLowerCase()
        return {
            status:
                COMMON_ERROR_STATUSES[
                    error.code as keyof typeof COMMON_ERROR_STATUSES
                ] ?? 500,
            headers,
            body: JSON.stringify({ error: code }),
        }
    }
    response.headers['cache-control'] = 'no-store'
    return response
}

const handler = new OpenAPIHandler(router, {
    plugins: [new ResponseHeadersPlugin()],
    interceptors: [legacyFailure],
})

/**
 * Serve one request from the router, or null when no endpoint answers this path
 * and the caller should fall through to the routes that are not commands
 * (passkey pages, release downloads, the locked-changes stream).
 */
export async function serveApi(
    request: Request,
    context: { env: any; ctx: any },
): Promise<Response | null> {
    const { matched, response } = await handler.handle(request, {
        context: { ...context, request },
    })
    return matched ? response : null
}
