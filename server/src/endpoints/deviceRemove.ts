import * as v from 'valibot'
import { eq } from 'drizzle-orm'
import { base, owner, refuse } from '../auth.ts'
import { db } from '../db.ts'
import { devices } from '../schema.ts'

/** DELETE /device?id=: forget one device. */
export const deviceRemove = base
    .route({ method: 'DELETE', path: '/device', operationId: 'deviceRemove' })
    .use(owner)
    .input(v.object({ id: v.string() }))
    .output(v.object({ removed: v.boolean() }))
    .handler(async ({ input, context }) => {
        if (!/^dev_[A-Za-z0-9-]{8,64}$/.test(input.id))
            refuse('BAD_REQUEST', 'invalid_request')
        await db(context.env).delete(devices).where(eq(devices.id, input.id))
        return { removed: true }
    })
