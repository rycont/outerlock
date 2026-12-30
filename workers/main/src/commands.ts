// The command registry: one procedure per action, and every entry point (HTTP,
// mail, MCP) runs these same procedures. Nothing here decides who may call what:
// an entry point authenticates, and then every command is available to it.
//
// Inputs are Valibot schemas (they double as JSON Schema for MCP through
// @orpc/valibot). Each procedure carries its OpenAPI meta so the HTTP surface
// keeps the paths and methods that already exist.
import { os } from '@orpc/server'
import { openapi } from '@orpc/openapi'
import * as valibot from 'valibot'

/** What a command needs from the worker: the authority methods, nothing else. */
export interface CommandPorts {
    run(command: CommandName, input: unknown): Promise<unknown>
}

const procedure = <
    Input extends valibot.GenericSchema,
    Output extends valibot.GenericSchema,
>(
    meta: {
        method: 'GET' | 'POST'
        path: string
        operationId: string
        summary: string
    },
    input: Input,
    output: Output,
    handler: (context: {
        input: valibot.InferOutput<Input>
        context: CommandPorts
    }) => Promise<valibot.InferOutput<Output>>,
) =>
    os
        .meta(openapi(meta))
        .input(input)
        .output(output)
        .handler(({ input, context }) => handler({ input, context }))

const Nothing = valibot.object({})
/** A command whose callers send no body at all still has to answer. */
const NoBody = valibot.fallback(valibot.object({}), {})
const Locked = valibot.object({
    locked: valibot.boolean(),
    packages: valibot.array(valibot.string()),
})
const Session = valibot.object({
    until: valibot.number(),
    rate: valibot.optional(valibot.number()),
})
const Credit = valibot.object({
    seconds: valibot.number(),
    reason: valibot.optional(valibot.string()),
    operationId: valibot.string(),
})

/**
 * Every command, in one place. `public` marks the reads that need no
 * authentication; everything else needs an authenticated entry point and
 * nothing more.
 */
export const COMMANDS = {
    lock: {
        public: false,
        procedure: procedure(
            {
                method: 'POST',
                path: '/api/lock',
                operationId: 'lock',
                summary: '잠그기',
            },
            valibot.fallback(
                valibot.object({
                    ifCurrent: valibot.optional(valibot.string()),
                }),
                {},
            ),
            Nothing,
            ({ input, context }) =>
                context.run('lock', input) as Promise<object>,
        ),
    },
    unlock: {
        public: false,
        procedure: procedure(
            {
                method: 'POST',
                path: '/api/unlock',
                operationId: 'unlock',
                summary: '열기',
            },
            Session,
            Nothing,
            ({ input, context }) =>
                context.run('unlock', input) as Promise<object>,
        ),
    },
    socialOn: {
        public: false,
        procedure: procedure(
            {
                method: 'POST',
                path: '/api/social-mode/on',
                operationId: 'socialOn',
                summary: '사회적 상황 모드 켜기',
            },
            NoBody,
            Nothing,
            ({ input, context }) =>
                context.run('socialOn', input) as Promise<object>,
        ),
    },
    socialOff: {
        public: false,
        procedure: procedure(
            {
                method: 'POST',
                path: '/api/social-mode/off',
                operationId: 'socialOff',
                summary: '사회적 상황 모드 끄기',
            },
            NoBody,
            Nothing,
            ({ input, context }) =>
                context.run('socialOff', input) as Promise<object>,
        ),
    },
    credit: {
        public: false,
        procedure: procedure(
            {
                method: 'POST',
                path: '/api/credit',
                operationId: 'credit',
                summary: '시간 적립',
            },
            Credit,
            Nothing,
            ({ input, context }) =>
                context.run('credit', input) as Promise<object>,
        ),
    },
    unlockTerms: {
        public: false,
        procedure: procedure(
            {
                method: 'POST',
                path: '/api/open-targets',
                operationId: 'unlockTerms',
                summary: '열기 조건',
            },
            NoBody,
            valibot.object({
                rate: valibot.number(),
                targets: valibot.array(valibot.string()),
            }),
            ({ input, context }) =>
                context.run('unlockTerms', input) as Promise<{
                    rate: number
                    targets: string[]
                }>,
        ),
    },
    lockState: {
        public: true,
        procedure: procedure(
            {
                method: 'GET',
                path: '/locked',
                operationId: 'lockState',
                summary: '잠금 상태',
            },
            Nothing,
            Locked,
            ({ input, context }) =>
                context.run('lockState', input) as Promise<{
                    locked: boolean
                    packages: string[]
                }>,
        ),
    },
    balance: {
        public: false,
        procedure: procedure(
            {
                method: 'GET',
                path: '/balance',
                operationId: 'balance',
                summary: '잔액',
            },
            Nothing,
            valibot.object({ balanceSeconds: valibot.number() }),
            ({ input, context }) =>
                context.run('balance', input) as Promise<{
                    balanceSeconds: number
                }>,
        ),
    },
    featureState: {
        public: false,
        procedure: procedure(
            {
                method: 'GET',
                path: '/feature-state',
                operationId: 'featureState',
                summary: '기능 상태',
            },
            valibot.object({ name: valibot.string() }),
            valibot.object({ enabled: valibot.boolean() }),
            ({ input, context }) =>
                context.run('featureState', input) as Promise<{
                    enabled: boolean
                }>,
        ),
    },
    socialEnabled: {
        public: true,
        procedure: procedure(
            {
                method: 'GET',
                path: '/api/social-mode',
                operationId: 'socialEnabled',
                summary: '모드 켜짐 여부',
            },
            Nothing,
            valibot.object({ enabled: valibot.boolean() }),
            ({ input, context }) =>
                context.run('socialEnabled', input) as Promise<{
                    enabled: boolean
                }>,
        ),
    },
} as const

export type CommandName = keyof typeof COMMANDS

/** The names, for tests that require every entry point to offer all of them. */
export const COMMAND_NAMES = Object.keys(COMMANDS) as CommandName[]

/** The oRPC router the HTTP, mail and MCP adapters all read from. */
export const router = Object.fromEntries(
    Object.entries(COMMANDS).map(([name, command]) => [
        name,
        command.procedure,
    ]),
)
