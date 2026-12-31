import { randomUUID } from 'node:crypto'
import * as valibot from 'valibot'
import { base, owner, refuse } from '../auth.ts'
import { db } from '../db.ts'
import { catalog, current } from '../state.ts'
import { sessions } from '../schema.ts'

/** GET /unlock: the session view the app renders. */
export const unlock = base
    .route({ method: 'GET', path: '/unlock' })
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
            targets: valibot.array(
                valibot.object({
                    name: valibot.string(),
                    kind: valibot.string(),
                    groups: valibot.array(valibot.string()),
                }),
            ),
            asOf: valibot.number(),
        }),
    )
    .handler(async ({ input, context }) => {
        const now = Date.now()
        const store = db(context.env)
        const open = await current(store, now)
        const rows = open?.wildcard ? [] : await catalog(store)
        const opened = rows
            .filter((row) => open?.targets.includes(row.name))
            .map((row) => ({
                name: row.name,
                kind: row.kind,
                groups: row.groups,
            }))
        return {
            locked: open === null,
            relockAt: open?.endsAt ?? null,
            remainingMs: open ? Math.max(0, open.endsAt - now) : null,
            // The open window's own price. With nothing open there is no price to
            // quote, because the caller states its own when it opens; 1x is the
            // ordinary one.
            rate: open
                ? { num: open.rateNum, den: open.rateDen }
                : { num: 1, den: 1 },
            targets: opened,
            asOf: now,
        }
    })
