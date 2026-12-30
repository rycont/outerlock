import * as valibot from 'valibot'
import { base, owner, refuse } from '../auth.ts'
import { db } from '../db.ts'
import { featureState } from '../schema.ts'
import { FEATURES, SOCIAL_MODE } from '../features.ts'
import { close, current } from '../state.ts'
import { notify } from '../push.ts'
import { sync } from '../nextdns.ts'

/** PUT /feature-state {name, enabled}: set one switch. */
export const featureSet = base
    .route({ method: 'PUT', path: '/feature-state' })
    .use(owner)
    .input(
        valibot.strictObject({
            name: valibot.string(),
            enabled: valibot.boolean(),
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
        // Turning the mode off closes what it allowed; nothing else closes here.
        if (!input.enabled && input.name === SOCIAL_MODE) {
            const open = await current(store)
            if (open) await close(store, open, now)
            context.ctx.waitUntil(notify(context.env, context.ctx))
            context.ctx.waitUntil(sync(context.env))
        }
        return { name: input.name, enabled: input.enabled }
    })
