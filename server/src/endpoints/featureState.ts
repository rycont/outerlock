import * as valibot from 'valibot'
import { base, owner } from '../auth.ts'
import { db } from '../db.ts'
import { featureState as switches } from '../schema.ts'

const view = (row: { name: string; enabled: number; updatedAt: number }) => ({
    name: row.name,
    enabled: row.enabled === 1,
    updatedAt: row.updatedAt ?? null,
})

/** GET /feature-state: the switches there are. */
export const featureState = base
    .route({
        method: 'GET',
        path: '/feature-state',
        summary: 'Read the switches',
        description:
            'Every switch the app reads to decide what to show. The server stores them and never interprets one.',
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
        const rows = await store.select().from(switches).all()
        return { features: rows.map(view) }
    })
