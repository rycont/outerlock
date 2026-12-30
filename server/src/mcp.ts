// /mcp serves the same procedures as tools. The procedures keep their own
// authorization, so a tool call is exactly as privileged as the HTTP call.
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server'
import { McpRegistrar } from '@orpc/mcp'
import { router } from './api.ts'
import type { ApiContext } from './auth.ts'

const registrar = new McpRegistrar(router)

export async function serveMcp(
    request: Request,
    env: ApiContext['env'],
    ctx: ExecutionContext,
) {
    const handler = createMcpHandler(async () => {
        const server = new McpServer({ name: 'outerlock', version: '1' })
        await registrar.register(server, { context: { env, ctx, request } })
        return server
    })
    return handler.fetch(request)
}
