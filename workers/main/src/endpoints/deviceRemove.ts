import * as v from 'valibot'
import { answer, base, owner, refuse } from '../auth.ts'
import { unregisterDevice } from '../../d1-authority/devices.mjs'

/** DELETE /device?id=: forget one device. */
export const deviceRemove = base
    .route({ method: 'DELETE', path: '/device', operationId: 'deviceRemove' })
    .use(owner)
    .input(v.object({ id: v.string() }))
    .output(v.object({ removed: v.boolean() }))
    .handler(async ({ input, context }) => {
        if (!/^dev_[A-Za-z0-9-]{8,64}$/.test(input.id))
            throw refuse('BAD_REQUEST', 'invalid_request')
        return answer(
            await unregisterDevice(context.env.AUTHORITY, input.id),
        )
    })
