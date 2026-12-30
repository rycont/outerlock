import * as v from 'valibot'
import { base } from '../auth.ts'
import { FCM_OUTBOX } from '../relay.js'

/** GET /push/status: whether the push path is wired, and what the queue holds. */
export const pushStatus = base
    .route({ method: 'GET', path: '/push/status', operationId: 'pushStatus' })
    .output(v.looseObject({ configured: v.boolean() }))
    .handler(async ({ context }) => {
        const { env } = context
        const status: Record<string, unknown> = {
            configured: Boolean(env.FCM_SERVICE_ACCOUNT),
        }
        if (!status.configured) return status
        try {
            const queue = env.RELAY.get(env.RELAY.idFromName(FCM_OUTBOX))
            const response = await queue.fetch(
                'https://outerlock.internal/push/state',
            )
            Object.assign(status, await response.json())
        } catch (error) {
            status.error = String(error).slice(0, 200)
        }
        return status
    })
