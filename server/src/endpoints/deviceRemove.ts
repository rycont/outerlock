import * as valibot from 'valibot'
import { eq } from 'drizzle-orm'
import { base, owner, refuse } from '../auth.ts'
import { db } from '../db.ts'
import { devices } from '../schema.ts'

/** DELETE /device?id=: forget one device. */
export const deviceRemove = base
    .route({
        method: 'DELETE',
        path: '/device',
        summary: 'Remove a device',
        description:
            'Deletes a device so it stops receiving pushes and can no longer read the lock.',
    })
    .use(owner)
    .input(
        valibot.object({
            id: valibot.pipe(
                valibot.string(),
                valibot.description('Device id the server issued, as dev_...'),
            ),
        }),
    )
    .output(valibot.object({ removed: valibot.boolean() }))
    .handler(async ({ input, context }) => {
        if (!/^dev_[A-Za-z0-9-]{8,64}$/.test(input.id))
            refuse('BAD_REQUEST', 'invalid_request')
        await db(context.env).delete(devices).where(eq(devices.id, input.id))
        return { removed: true }
    })
