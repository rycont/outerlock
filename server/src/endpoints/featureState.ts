import * as valibot from 'valibot'
import { eq } from 'drizzle-orm'
import { base, owner } from '../auth.ts'
import { db } from '../db.ts'
import { featureState as switches } from '../schema.ts'
import { SOCIAL_MODE } from '../features.ts'

const view = (row: { enabled: number; updatedAt: number } | undefined) => ({
    enabled: row?.enabled === 1,
    updatedAt: row?.updatedAt ?? null,
})

/** GET /feature-state: the switches there are. */
export const featureState = base
    .route({
        method: 'GET',
        path: '/feature-state',
        summary: 'Read the switches',
        description:
            'The switches the app reads to decide what to show, such as social mode.',
    })
    .use(owner)
    .output(
        valibot.object({
            features: valibot.array(
                valibot.object({
                    name: valibot.string(),
                    enabled: valibot.boolean(),
                    updatedAt: valibot.nullable(valibot.number()),
                }),
            ),
        }),
    )
    .handler(async ({ context }) => {
        const store = db(context.env)
        const row = await store
            .select()
            .from(switches)
            .where(eq(switches.name, SOCIAL_MODE))
            .get()
        return {
            features: [{ name: SOCIAL_MODE, ...view(row) }],
        }
    })
