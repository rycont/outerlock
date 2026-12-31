import { randomUUID } from 'node:crypto'
import * as valibot from 'valibot'
import { base, owner, refuse } from '../auth.ts'
import { db } from '../db.ts'
import { eq } from 'drizzle-orm'
import { balance, catalog, close, current } from '../state.ts'
import { featureState } from '../schema.ts'
import { SOCIAL_MODE } from '../features.ts'
import { sessionTargets, sessions } from '../schema.ts'
import { send } from '../fcm.ts'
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
            // Omitted opens everything (the wildcard). A list opens exactly those
            // catalog entries, which is what a partial unlock is.
            targets: valibot.optional(valibot.array(valibot.string())),
            // Stated only when the caller is repeating a price it showed the
            // owner. Left out, the server prices the unlock itself.
            rate: valibot.optional(
                valibot.object({
                    num: valibot.number(),
                    den: valibot.number(),
                }),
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
            context.ctx.waitUntil(send(context.env, context.ctx))
            context.ctx.waitUntil(sync(context.env))
            return { locked: true, relockAt: null }
        }
        if (open) await close(store, open, now)
        const mode = await store
            .select()
            .from(featureState)
            .where(eq(featureState.name, SOCIAL_MODE))
            .get()
        const social = mode?.enabled === 1
        // The mode prices the app's own screens. It does not gate an unlock and it
        // does not price the assistant's: a caller that states no price, which is
        // what the mail command and the assistant send, opens at 1x whether the
        // mode is on or off. A caller that states a price is repeating what it
        // showed the owner, so a mode change between the screen and the tap cannot
        // raise it silently: 1x is the social rate and needs the mode on, 2x is the
        // emergency unlock in settings, 0 is a free window.
        const rate = input.rate ?? { num: 1, den: 1 }
        // A stated rate is a fraction of the seconds; it has to be one.
        if (rate.den <= 0 || rate.num < 0) refuse('BAD_REQUEST', 'invalid_rate')
        const emergency = rate.num === 2 * rate.den
        const free = rate.num === 0
        if (input.rate && !emergency && !free && !social)
            refuse('CONFLICT', 'rate_changed')
        // Opening costs the balance; it cannot be spent into the negative.
        const seconds = Math.floor((input.until - now) / 1000)
        const cost = Math.floor((seconds * rate.num) / rate.den)
        if (cost > (await balance(store)))
            refuse('CONFLICT', 'insufficient_balance')
        const id = randomUUID()
        const wanted = input.targets?.filter((name) => name.length > 0) ?? []
        // An empty list would open nothing while looking open; treat it as the
        // wildcard the caller actually asked for.
        const wildcard = wanted.length === 0
        if (!wildcard) {
            const known = new Set((await catalog(store)).map((row) => row.name))
            const unknown = wanted.filter((name) => !known.has(name))
            if (unknown.length > 0) refuse('BAD_REQUEST', 'unknown_target')
        }
        await store.insert(sessions).values({
            id,
            startsAt: now,
            endsAt: input.until,
            closedAt: null,
            rateNum: rate.num,
            rateDen: rate.den,
            wildcard: wildcard ? 1 : 0,
        })
        if (!wildcard)
            await store
                .insert(sessionTargets)
                .values(
                    wanted.map((name) => ({ sessionId: id, entityName: name })),
                )
        context.ctx.waitUntil(send(context.env, context.ctx))
        context.ctx.waitUntil(sync(context.env))
        return { locked: false, relockAt: input.until }
    })
