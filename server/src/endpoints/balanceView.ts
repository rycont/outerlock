import * as v from 'valibot'
import { base, owner } from '../auth.ts'
import { db } from '../db.ts'
import { balance } from '../state.ts'
import { ledger } from '../schema.ts'

/** GET /balance: what is left. */
export const balanceView = base
    .route({ method: 'GET', path: '/balance', operationId: 'balance' })
    .use(owner)
    .output(v.object({ balanceSeconds: v.number() }))
    .handler(async ({ context }) => ({
        balanceSeconds: await balance(db(context.env)),
    }))
