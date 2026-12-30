import { randomUUID } from 'node:crypto'
import * as valibot from 'valibot'
import { base, owner } from '../auth.ts'
import { db } from '../db.ts'
import { ledger } from '../schema.ts'

/** POST /balance {deltaSeconds, reason}: one owner entry. */
export const balanceAppend = base
    .route({ method: 'POST', path: '/balance', operationId: 'balanceAppend' })
    .use(owner)
    .input(
        valibot.strictObject({
            deltaSeconds: valibot.pipe(valibot.number(), valibot.integer()),
            reason: valibot.pipe(
                valibot.string(),
                valibot.minLength(1),
                valibot.maxLength(500),
            ),
        }),
    )
    .output(valibot.object({ balanceSeconds: valibot.number() }))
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
