import { randomUUID } from 'node:crypto'
import * as valibot from 'valibot'
import { base, owner, refuse } from '../auth.ts'
import { db } from '../db.ts'
import { balance, catalog, close, current } from '../state.ts'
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
        // The price is the caller's, and nothing here reads a switch: 1x is an
        // ordinary unlock and the default for a caller that states no price (the
        // mail command and the assistant), 2x is the emergency unlock in settings,
        // 0 is a free window over the targets it names.
        const rate = input.rate ?? { num: 1, den: 1 }
        if (
            rate.den <= 0 ||
            rate.num < 0 ||
            (rate.num !== 0 &&
                rate.num !== rate.den &&
                rate.num !== 2 * rate.den)
        )
            refuse('BAD_REQUEST', 'invalid_rate')
        const wanted = input.targets?.filter((name) => name.length > 0) ?? []
        // An empty list would open nothing while looking open; treat it as the
        // wildcard the caller actually asked for.
        const wildcard = wanted.length === 0
        // A free window opens what it names; it never opens everything.
        if (rate.num === 0 && wildcard) refuse('BAD_REQUEST', 'invalid_rate')
        // Opening costs the balance; it cannot be spent into the negative. The
        // emergency unlock is the exception: it is charged double and may take the
        // balance below zero, because it is the way out when nothing is left.
        const seconds = Math.floor((input.until - now) / 1000)
        const cost = Math.floor((seconds * rate.num) / rate.den)
        if (rate.num !== 2 * rate.den && cost > (await balance(store)))
            refuse('CONFLICT', 'insufficient_balance')
        const id = randomUUID()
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
