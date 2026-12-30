import { randomUUID } from 'node:crypto'
import * as valibot from 'valibot'
import { base, owner, refuse } from '../auth.ts'
import { db } from '../db.ts'
import { eq } from 'drizzle-orm'
import { balance, close, current } from '../state.ts'
import { featureState } from '../schema.ts'
import { SOCIAL_MODE } from '../features.ts'
import { sessions } from '../schema.ts'
import { notify } from '../push.ts'
import { sync } from '../nextdns.ts'

/**
 * POST /unlock {until, rate}: open until `until`, or close now by asking for an
 * end time that is not in the future. The price is the caller's, the server
 * books what was actually open.
 */
export const unlockSet = base
    .route({ method: 'POST', path: '/unlock' })
    .use(owner)
    .input(
        valibot.strictObject({
            until: valibot.number(),
            rate: valibot.optional(
                valibot.object({
                    num: valibot.number(),
                    den: valibot.number(),
                }),
                {
                    num: 1,
                    den: 1,
                },
            ),
        }),
    )
    .output(
        valibot.object({
            locked: valibot.boolean(),
            relockAt: valibot.nullable(valibot.number()),
        }),
    )
    .handler(async ({ input, context }) => {
        const store = db(context.env)
        const now = Date.now()
        const open = await current(store, now)
        if (input.until <= now) {
            if (open) await close(store, open, now)
            context.ctx.waitUntil(notify(context.env, context.ctx))
            context.ctx.waitUntil(sync(context.env))
            return { locked: true, relockAt: null }
        }
        // Opening is what the social mode exists to allow; closing never is.
        const mode = await store
            .select()
            .from(featureState)
            .where(eq(featureState.name, SOCIAL_MODE))
            .get()
        if (mode?.enabled !== 1) refuse('CONFLICT', 'social_mode_off')
        if (open) await close(store, open, now)
        const rate = input.rate ?? { num: 1, den: 1 }
        // Opening costs the balance; it cannot be spent into the negative.
        const seconds = Math.floor((input.until - now) / 1000)
        const cost = Math.floor((seconds * rate.num) / rate.den)
        if (cost > (await balance(store)))
            refuse('CONFLICT', 'insufficient_balance')
        await store.insert(sessions).values({
            id: randomUUID(),
            startsAt: now,
            endsAt: input.until,
            closedAt: null,
            rateNum: rate.num,
            rateDen: rate.den,
            wildcard: 1,
        })
        context.ctx.waitUntil(notify(context.env, context.ctx))
        context.ctx.waitUntil(sync(context.env))
        return { locked: false, relockAt: input.until }
    })
