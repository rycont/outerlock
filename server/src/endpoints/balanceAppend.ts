import { randomUUID } from 'node:crypto'
import * as valibot from 'valibot'
import { base, owner } from '../auth.ts'
import { db } from '../db.ts'
import { ledger } from '../schema.ts'

/** POST /balance {deltaSeconds, reason}: one owner entry. */
export const balanceAppend = base
    .route({ method: 'POST', path: '/balance' })
    .use(owner)
    .input(
        valibot.strictObject({
            deltaSeconds: valibot.pipe(valibot.number(), valibot.integer()),
            reason: valibot.pipe(
                valibot.string(),
                valibot.minLength(1),
                valibot.maxLength(500),
            ),
            // The same operation twice is one entry. A mail delivery that is
            // retried carries the same Message-ID, so it lands here as well.
            operation: valibot.optional(
                valibot.pipe(
                    valibot.string(),
                    valibot.minLength(8),
                    valibot.maxLength(200),
                ),
            ),
        }),
    )
    .output(
        valibot.object({
            balanceSeconds: valibot.number(),
            applied: valibot.boolean(),
        }),
    )
    .handler(async ({ input, context }) => {
        const store = db(context.env)
        const written = await store
            .insert(ledger)
            .values({
                id: randomUUID(),
                at: Date.now(),
                deltaSeconds: input.deltaSeconds,
                kind: input.deltaSeconds > 0 ? 'deposit' : 'withdraw',
                reason: input.reason,
                operation: input.operation ?? null,
            })
            .onConflictDoNothing({ target: ledger.operation })
            .returning({ id: ledger.id })
        const { balance } = await import('../state.ts')
        return {
            balanceSeconds: await balance(store),
            applied: written.length > 0,
        }
    })
