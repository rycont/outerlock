// One router, one adapter. Every endpoint is a file in ./endpoints and the file
// name is the procedure name.
import { OpenAPIHandler } from '@orpc/openapi/fetch'
import { COMMON_ERROR_STATUSES, ORPCError } from '@orpc/server'
import { ResponseHeadersPlugin } from '@orpc/server/plugins'
import type { ApiContext } from './auth.ts'

const modules = import.meta.glob('./endpoints/*.ts', { eager: true }) as Record<
    string,
    Record<string, unknown>
>

export const router: Record<string, any> = {}
for (const [path, module] of Object.entries(modules)) {
    const name = path.slice('./endpoints/'.length).replace(/\.ts$/, '')
    const procedure = module[name]
    if (!procedure) throw new Error(`${path} must export ${name}`)
    router[name] = procedure
}

const failure = async (options: any) => {
    try {
        const response = await options.next(options)
        response.headers['cache-control'] = 'no-store'
        return response
    } catch (error) {
        if (!(error instanceof ORPCError)) throw error
        const headers: Record<string, string> = {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
        }
        for (const [name, value] of options.context.resHeaders ?? [])
            headers[name] = value
        const data = error.data as { error?: unknown } | undefined
        return {
            status:
                COMMON_ERROR_STATUSES[
                    error.code as keyof typeof COMMON_ERROR_STATUSES
                ] ?? 500,
            headers,
            body: JSON.stringify({
                error:
                    typeof data?.error === 'string'
                        ? data.error
                        : error.code.toLowerCase(),
            }),
        }
    }
}

const handler = new OpenAPIHandler<ApiContext>(router, {
    plugins: [new ResponseHeadersPlugin()],
    interceptors: [failure],
})

/** Serve one request from the router, or null when no endpoint answers it. */
export async function serveApi(
    request: Request,
    env: ApiContext['env'],
    ctx: ExecutionContext,
): Promise<Response | null> {
    const { matched, response } = await handler.handle(request, {
        context: { env, ctx, request },
    })
    return matched ? response : null
}
