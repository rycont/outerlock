import * as valibot from 'valibot'
import { base, owner, refuse } from '../auth.ts'
import { db } from '../db.ts'
import { featureState } from '../schema.ts'
import { FEATURES } from '../features.ts'

/** PUT /feature-state {name, enabled}: set one switch. */
export const featureSet = base
    .route({
        method: 'PUT',
        path: '/feature-state',
        summary: 'Set a switch',
        description:
            'Turns a switch on or off. The server stores it; the app reads it and picks its screens.',
    })
    .use(owner)
    .input(
        valibot.strictObject({
            name: valibot.pipe(
                valibot.string(),
                valibot.description(
                    'Switch name. The only one is social-mode.',
                ),
            ),
            enabled: valibot.pipe(
                valibot.boolean(),
                valibot.description('Whether the switch is on.'),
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
        const now = Date.now()
        await store
            .insert(featureState)
            .values({
                name: input.name,
                enabled: input.enabled ? 1 : 0,
                updatedAt: now,
            })
            .onConflictDoUpdate({
                target: featureState.name,
                set: { enabled: input.enabled ? 1 : 0, updatedAt: now },
            })
        return { name: input.name, enabled: input.enabled }
    })
