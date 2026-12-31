import { randomUUID } from 'node:crypto'
import * as valibot from 'valibot'
import { base, owner, refuse } from '../auth.ts'
import { db } from '../db.ts'
import { catalog, current } from '../state.ts'
import { featureState } from '../schema.ts'
import { SOCIAL_MODE } from '../features.ts'
import { eq } from 'drizzle-orm'
import { sessions } from '../schema.ts'

/** GET /unlock: the session view the app renders. */
export const unlock = base
    .route({ method: 'GET', path: '/unlock' })
    .use(owner)
    .input(
        valibot.optional(
            valibot.object({
                // Whose quote to report while nothing is open. The app's screens
                // show the social price or the emergency one; the assistant never
                // states a price, so an unlock it sends always costs 1x.
                quote: valibot.optional(
                    valibot.picklist(['app', 'assistant']),
                    'app',
                ),
            }),
            {},
        ),
    )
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
        const mode = await store
            .select()
            .from(featureState)
            .where(eq(featureState.name, SOCIAL_MODE))
            .get()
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
            // The open window's own price, or what opening now would cost the
            // caller that asks. The app shows that price before it asks to open;
            // the assistant's unlock states no price and costs 1x either way.
            rate: open
                ? { num: open.rateNum, den: open.rateDen }
                : input.quote === 'assistant' || mode?.enabled === 1
                  ? { num: 1, den: 1 }
                  : { num: 2, den: 1 },
            targets: opened,
            asOf: now,
        }
    })
