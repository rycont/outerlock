import * as valibot from 'valibot'
import { base, owner } from '../auth.ts'
import { db } from '../db.ts'
import { balance } from '../state.ts'
import { ledger } from '../schema.ts'

/** GET /balance: what is left. */
export const balanceView = base
    .route({
        method: 'GET',
        path: '/balance',
        summary: 'Read the balance',
        description:
            'The balance in seconds: what is left to spend on unlocks.',
    })
    .use(owner)
    .output(valibot.object({ balanceSeconds: valibot.number() }))
    .handler(async ({ context }) => ({
        balanceSeconds: await balance(db(context.env)),
    }))
