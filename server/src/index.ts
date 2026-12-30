import { serveApi } from './api.ts'
import { receiveMail } from './mail.ts'
import { decay, minute, noon } from './crons.ts'
import type { Env } from './db.ts'

export default {
    async fetch(request: Request, env: Env, ctx: ExecutionContext) {
        const answered = await serveApi(request, env, ctx)
        if (answered) return answered
        const url = new URL(request.url)
        if (url.pathname.startsWith('/releases/'))
            return new Response('not found', { status: 404 })
        return new Response('not found', { status: 404 })
    },
    async email(message: ForwardableEmailMessage, env: Env, ctx: ExecutionContext) {
        return receiveMail(message, env, ctx)
    },
    async scheduled(event: ScheduledController, env: Env, ctx: ExecutionContext) {
        if (event.cron === '* * * * *') return minute(env, ctx)
        if (event.cron === '0 3 * * *') return noon(env, ctx)
        if (event.cron === '0 15 * * *') return decay(env)
    },
}
