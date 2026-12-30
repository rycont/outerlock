import * as v from 'valibot'
import { answer, base, owner, refuse } from '../auth.ts'
import { appendOwnerBalance } from '../../d1-authority/balance.mjs'

/** POST /balance: append one owner entry. */
export const balanceAppend = base
    .route({ method: 'POST', path: '/balance', operationId: 'balanceAppend' })
    .use(owner)
    .input(v.unknown())
    .output(v.looseObject({}))
    .handler(async ({ input, context }) => {
        if (!input || typeof input !== 'object' || Array.isArray(input))
            throw refuse('BAD_REQUEST', 'invalid_request')
        return answer(
            await appendOwnerBalance(context.env.AUTHORITY, input as object),
        )
    })
