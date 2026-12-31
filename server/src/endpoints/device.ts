import { randomUUID } from 'node:crypto'
import * as valibot from 'valibot'
import { eq } from 'drizzle-orm'
import { base, owner, refuse } from '../auth.ts'
import { db } from '../db.ts'
import { devices } from '../schema.ts'

/** POST /device {platform, fcmToken}: remember where to push. */
export const device = base
    .route({
        method: 'POST',
        path: '/device',
        summary: 'Register a device',
        description:
            'Stores the push token of a device and returns the secret it reads the lock with.',
    })
    .use(owner)
    .input(
        valibot.strictObject({
            platform: valibot.pipe(
                valibot.picklist(['android', 'linux']),
                valibot.description('Platform the push token belongs to.'),
            ),
            fcmToken: valibot.pipe(
                valibot.string(),
                valibot.minLength(16),
                valibot.maxLength(4096),
                valibot.description('FCM push token the device received.'),
            ),
        }),
    )
    .output(valibot.object({ id: valibot.string(), secret: valibot.string() }))
    .handler(async ({ input, context }) => {
        const store = db(context.env)
        const now = Date.now()
        const existing = await store
            .select()
            .from(devices)
            .where(eq(devices.token, input.fcmToken))
            .get()
        const id = existing?.id ?? `dev_${randomUUID()}`
        // A device keeps one secret for its life: re-registering the same push
        // token must not hand a new reader the old device's authority.
        const secret = existing?.secret ?? randomUUID().replace(/-/g, '')
        await store
            .insert(devices)
            .values({
                id,
                platform: input.platform,
                token: input.fcmToken,
                secret,
                updatedAt: now,
            })
            .onConflictDoUpdate({
                target: devices.id,
                set: { platform: input.platform, updatedAt: now, secret },
            })
        return { id, secret }
    })
