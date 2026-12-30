import { randomUUID } from 'node:crypto'
import * as v from 'valibot'
import { base, owner } from '../auth.ts'
import { db } from '../db.ts'
import { ledger } from '../schema.ts'

/** POST /balance {deltaSeconds, reason}: one owner entry. */
export const balanceAppend = base
    .route({ method: 'POST', path: '/balance', operationId: 'balanceAppend' })
    .use(owner)
    .input(
        v.strictObject({
            deltaSeconds: v.pipe(v.number(), v.integer()),
            reason: v.pipe(v.string(), v.minLength(1), v.maxLength(500)),
        }),
    )
    .output(v.object({ balanceSeconds: v.number() }))
    .handler(async ({ input, context }) => {
        const store = db(context.env)
        await store.insert(ledger).values({
            id: randomUUID(),
            at: Date.now(),
            deltaSeconds: input.deltaSeconds,
            kind: input.deltaSeconds > 0 ? 'deposit' : 'withdraw',
            reason: input.reason,
        })
        const { balance } = await import('../state.ts')
        return { balanceSeconds: await balance(store) }
    })
