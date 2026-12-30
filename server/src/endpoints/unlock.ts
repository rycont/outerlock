import { randomUUID } from 'node:crypto'
import * as valibot from 'valibot'
import { base, owner, refuse } from '../auth.ts'
import { db } from '../db.ts'
import { balance, close, current } from '../state.ts'
import { sessions } from '../schema.ts'
import { notify } from '../push.ts'

/** GET /unlock: the session view the app renders. */
export const unlock = base
    .route({ method: 'GET', path: '/unlock', operationId: 'unlockView' })
    .use(owner)
    .output(
        valibot.object({
            locked: valibot.boolean(),
            relockAt: valibot.nullable(valibot.number()),
            remainingMs: valibot.nullable(valibot.number()),
            rate: valibot.object({
                num: valibot.number(),
                den: valibot.number(),
            }),
            targets: valibot.array(valibot.string()),
            asOf: valibot.number(),
        }),
    )
    .handler(async ({ context }) => {
        const now = Date.now()
        const open = await current(db(context.env), now)
        return {
            locked: open === null,
            relockAt: open?.endsAt ?? null,
            remainingMs: open ? Math.max(0, open.endsAt - now) : null,
            rate: open
                ? { num: open.rateNum, den: open.rateDen }
                : { num: 1, den: 1 },
            targets: open?.wildcard ? ['*'] : (open?.targets ?? []),
            asOf: now,
        }
    })
