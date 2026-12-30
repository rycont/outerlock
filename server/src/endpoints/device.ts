import { randomUUID } from 'node:crypto'
import * as valibot from 'valibot'
import { eq } from 'drizzle-orm'
import { base, owner, refuse } from '../auth.ts'
import { db } from '../db.ts'
import { devices } from '../schema.ts'

/** POST /device {platform, fcmToken}: remember where to push. */
export const device = base
    .route({ method: 'POST', path: '/device', operationId: 'device' })
    .use(owner)
    .input(
        valibot.strictObject({
            platform: valibot.picklist(['android', 'linux']),
            fcmToken: valibot.pipe(
                valibot.string(),
                valibot.minLength(16),
                valibot.maxLength(4096),
            ),
        }),
    )
    .output(valibot.object({ id: valibot.string() }))
    .handler(async ({ input, context }) => {
        const store = db(context.env)
        const now = Date.now()
        const existing = await store
            .select()
            .from(devices)
            .where(eq(devices.token, input.fcmToken))
            .get()
        const id = existing?.id ?? `dev_${randomUUID()}`
        await store
            .insert(devices)
            .values({
                id,
                platform: input.platform,
                token: input.fcmToken,
                updatedAt: now,
            })
            .onConflictDoUpdate({
                target: devices.id,
                set: { platform: input.platform, updatedAt: now },
            })
        return { id }
    })
