// /mcp serves the same procedures as tools. The procedures keep their own
// authorization, so a tool call is exactly as privileged as the HTTP call.
import { createMcpHandler, McpServer } from '@modelcontextprotocol/server'
import { McpRegistrar } from '@orpc/mcp'
import { ValibotToJsonSchemaConverter } from '@orpc/valibot'
import { router } from './api.ts'
import type { ApiContext } from './auth.ts'

// Without a converter every tool advertises an empty object, because a valibot
// schema is not a Standard JSON Schema on its own.
const registrar = new McpRegistrar(router, {
    converters: [new ValibotToJsonSchemaConverter()],
})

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
