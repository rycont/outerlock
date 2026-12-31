// Mail is another entry point on the same procedures: the sender is verified
// here, and the reply carries the procedure result as it is.
import { call } from '@orpc/server'
import { router } from './api.ts'
import type { Env } from './db.ts'

const mailbox = (value: string | undefined) =>
    value && /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i.test(value.trim())
        ? value.trim()
        : null

const authResults = (raw: Uint8Array) => {
    const head = new TextDecoder().decode(raw.slice(0, 65536))
    const end = head.indexOf('\r\n\r\n')
    const block = end >= 0 ? head.slice(0, end) : head
    const fields: string[] = []
    for (const line of block.split('\r\n')) {
        if (/^[ \t]/.test(line) && fields.length)
            fields[fields.length - 1] += ' ' + line.trim()
        else fields.push(line)
    }
    return (
        fields
            .find((field) => /^authentication-results:/i.test(field))
            ?.slice(field('authentication-results').length) ?? null
    )
}
const field = (name: string) => name + ':'

export async function receiveMail(
    message: ForwardableEmailMessage,
    env: Env,
    ctx: ExecutionContext,
) {
    const commandTo = mailbox(env.MAIL_COMMAND_TO)
    const allowed = mailbox(env.ALLOWED_FROM)
    if (!commandTo || !allowed) return
    if (message.to.toLowerCase() !== commandTo.toLowerCase()) return
    const raw = new Uint8Array(await new Response(message.raw).arrayBuffer())
    const results = authResults(raw)
    if (!results) return
    if (results.split(';')[0].trim().toLowerCase() !== 'mx.cloudflare.net')
        return
    if (!/dmarc=pass/i.test(results)) return
    const from = (message.headers.get('from') ?? '').toLowerCase()
    if (!from.includes(allowed.toLowerCase())) return
    const sent = Date.parse(message.headers.get('date') ?? '')
    const now = Date.now()
    if (!Number.isFinite(sent) || Math.abs(now - sent) > 5 * 60_000) return

    const body = new TextDecoder()
        .decode(raw)
        .split('\r\n\r\n')
        .slice(1)
        .join('\r\n\r\n')
    const command = JSON.parse(body.trim() || '{}') as Record<string, unknown>
    const context = {
        env,
        ctx,
        request: new Request('https://outerlock.internal/mail'),
    }
    const { command: name, ...input } = command as {
        command?: string
        [key: string]: unknown
    }
    // One delivery is one entry: a retried message carries the same Message-ID,
    // so the ledger write can recognise it and stay idempotent.
    const messageId = message.headers.get('message-id')?.trim()
    if (name === 'balanceAppend' && messageId && input.operation === undefined)
        input.operation = 'mail:' + messageId
    const procedure = name ? router[name] : undefined
    if (!procedure) {
        await message.reply({
            from: message.to,
            subject: 'outerlock: unknown command',
            text: JSON.stringify({
                error: 'unknown command',
                procedures: Object.keys(router).sort(),
            }),
        })
        return
    }
    const answer = await call(
        procedure,
        Object.keys(input).length ? input : undefined,
        { context: { ...context, mail: true } },
    )
    await message.reply({
        from: message.to,
        subject: 'outerlock: ' + String(command.command ?? 'invalid'),
        text: JSON.stringify(answer),
    })
}
