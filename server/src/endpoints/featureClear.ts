import * as valibot from 'valibot'
import { base, owner, refuse } from '../auth.ts'
import { db } from '../db.ts'
import { featureState } from '../schema.ts'
import { FEATURES, SOCIAL_MODE } from '../features.ts'
import { close, current } from '../state.ts'
import { notify } from '../push.ts'
import { sync } from '../nextdns.ts'

/** DELETE /feature-state?name=: switch one feature off. */
export const featureClear = base
    .route({
        method: 'DELETE',
        path: '/feature-state',
    })
    .use(owner)
    .input(valibot.object({ name: valibot.string() }))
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
        if (input.name === SOCIAL_MODE) {
            const open = await current(store)
            if (open) await close(store, open, Date.now())
            context.ctx.waitUntil(notify(context.env, context.ctx))
            context.ctx.waitUntil(sync(context.env))
        }
        return { name: input.name, enabled: false }
    })
