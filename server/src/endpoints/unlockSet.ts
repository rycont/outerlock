import { randomUUID } from 'node:crypto'
import * as valibot from 'valibot'
import { base, owner, refuse } from '../auth.ts'
import { db } from '../db.ts'
import { catalog, close, current } from '../state.ts'
import { sessionTargets, sessions } from '../schema.ts'
import { send } from '../fcm.ts'
import { sync } from '../nextdns.ts'

/**
 * POST /unlock {until, rate}: open until `until`, or close now by asking for an
 * end time that is not in the future. The price is the caller's, the server
 * books what was actually open.
 */
export const unlockSet = base
    .route({
        method: 'POST',
        path: '/unlock',
        summary: 'Open or close the lock',
        description:
            'Opens until the given time over the named entries, or closes now by naming a time that is not in the future. The close books the seconds that were actually open.',
    })
    .use(owner)
    .input(
        valibot.strictObject({
            until: valibot.pipe(
                valibot.number(),
                valibot.description(
                    'Unix ms the window ends. At or before now closes the open window instead.',
                ),
            ),
            // Omitted opens everything (the wildcard). A list opens exactly those
            // catalog entries, which is what a partial unlock is.
            targets: valibot.optional(
                valibot.pipe(
                    valibot.array(valibot.string()),
                    valibot.description(
                        'Entry or group names to open. Omit for everything.',
                    ),
                ),
            ),
            // Stated only when the caller is repeating a price it showed the
            // owner. Left out, the server prices the unlock itself.
            // The multiple of the seconds the window costs. Left out, 1.
            rate: valibot.optional(
                valibot.pipe(
                    valibot.number(),
                    valibot.description(
                        'Multiple of the open seconds the window costs. Omitted means 1.',
                    ),
                ),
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
        // The price is the caller's and nothing else decides it: the server books
        // floor(open seconds * rate) when the window closes. Whether a rate is
        // allowed, doubled or free is the client's policy, not the server's.
        const rate = input.rate ?? 1
        if (!Number.isFinite(rate) || rate < 0)
            refuse('BAD_REQUEST', 'invalid_rate')
        const wanted = input.targets?.filter((name) => name.length > 0) ?? []
        // An empty list would open nothing while looking open; treat it as the
        // wildcard the caller actually asked for.
        const wildcard = wanted.length === 0
        const id = randomUUID()
        // The caller names an entry or a group. Every entry is itself, so naming
        // one entry is the same request; a group name reaches the entries that
        // carry it, and no entry carries a group until one is written.
        const opened = wildcard
            ? []
            : (await catalog(store))
                  .filter(
                      (row) =>
                          wanted.includes(row.name) ||
                          row.groups.some((group) => wanted.includes(group)),
                  )
                  .map((row) => row.name)
        if (!wildcard && opened.length === 0)
            refuse('BAD_REQUEST', 'unknown_target')
        await store.insert(sessions).values({
            id,
            startsAt: now,
            endsAt: input.until,
            closedAt: null,
            rate,
            wildcard: wildcard ? 1 : 0,
        })
        if (!wildcard)
            await store
                .insert(sessionTargets)
                .values(
                    opened.map((name) => ({ sessionId: id, entityName: name })),
                )
        context.ctx.waitUntil(send(context.env, context.ctx))
        context.ctx.waitUntil(sync(context.env))
        return { locked: false, relockAt: input.until }
    })
