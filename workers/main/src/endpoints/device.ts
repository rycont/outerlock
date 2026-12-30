import * as v from 'valibot'
import { answer, base, owner, refuse } from '../auth.ts'
import { registerDevice } from '../../d1-authority/devices.mjs'

/** POST /device: register this device's push token. */
export const device = base
    .route({ method: 'POST', path: '/device', operationId: 'device' })
    .use(owner)
    .input(v.unknown())
    .output(v.object({ registered: v.boolean(), id: v.string() }))
    .handler(async ({ input, context }) => {
        if (!input || typeof input !== 'object' || Array.isArray(input))
            throw refuse('BAD_REQUEST', 'invalid_request')
        return answer(
            await registerDevice(context.env.AUTHORITY, input as object),
        )
    })
