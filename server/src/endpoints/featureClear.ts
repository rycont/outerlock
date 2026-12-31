import * as valibot from 'valibot'
import { base, owner, refuse } from '../auth.ts'
import { db } from '../db.ts'
import { featureState } from '../schema.ts'
import { FEATURES } from '../features.ts'

/** DELETE /feature-state?name=: switch one feature off. */
export const featureClear = base
    .route({
        method: 'DELETE',
        path: '/feature-state',
        summary: 'Turn a switch off',
        description:
            'Turns a switch off. The server stores it; the app reads it and picks its screens.',
    })
    .use(owner)
    .input(
        valibot.object({
            name: valibot.pipe(
                valibot.string(),
                valibot.description('Switch name to turn off.'),
            ),
        }),
    )
    .output(
        valibot.object({ name: valibot.string(), enabled: valibot.boolean() }),
    )
    .handler(async ({ input, context }) => {
        if (!FEATURES.includes(input.name as (typeof FEATURES)[number]))
            refuse('NOT_FOUND', 'unknown_feature')
        const store = db(context.env)
        await store
            .insert(featureState)
            .values({ name: input.name, enabled: 0, updatedAt: Date.now() })
            .onConflictDoUpdate({
                target: featureState.name,
                set: { enabled: 0, updatedAt: Date.now() },
            })
        return { name: input.name, enabled: false }
    })
