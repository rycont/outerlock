// The HTTP entry point. It is one adapter over the command registry: the same
// procedures the mail and MCP entry points call, served at the paths that
// already exist. Nothing here decides who may call what; the caller
// authenticates and then every command is available.
import { OpenAPIHandler } from '@orpc/openapi/fetch'
import { os } from '@orpc/server'
import { COMMANDS, type CommandPorts } from './commands.ts'

export const router = os.router(
    Object.fromEntries(
        Object.entries(COMMANDS).map(([name, command]) => [
            name,
            command.procedure,
        ]),
    ),
)

const handler = new OpenAPIHandler(router)

/**
 * Serve one request from the registry, or null when no command answers this
 * path and the caller should fall through to the routes that are not commands
 * yet (passkeys, releases, push status).
 */
export async function serveCommand(
    request: Request,
    run: CommandPorts['run'],
): Promise<Response | null> {
    const { matched, response } = await handler.handle(request, {
        context: { run },
    })
    return matched ? response : null
}
