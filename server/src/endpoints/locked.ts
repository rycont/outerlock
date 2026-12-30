import * as v from 'valibot'
import { base } from '../auth.ts'
import { db } from '../db.ts'
import { catalog, current } from '../state.ts'

/** GET /locked: every lock target and whether it is open right now. */
export const locked = base
    .route({ method: 'GET', path: '/locked', operationId: 'locked' })
    .output(
        v.array(
            v.object({
                name: v.string(),
                kind: v.string(),
                groups: v.array(v.string()),
                open: v.boolean(),
            }),
        ),
    )
    .handler(async ({ context }) => {
        const store = db(context.env)
        const open = await current(store)
        const rows = await catalog(store)
        return rows.map((row) => ({
            name: row.name,
            kind: row.kind,
            groups: row.groups,
            open: open?.wildcard === true || open?.targets.includes(row.name) === true,
        }))
    })
