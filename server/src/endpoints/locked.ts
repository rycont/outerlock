import * as v from 'valibot'
import { base } from '../auth.ts'
import { db } from '../db.ts'
import { catalog, current } from '../state.ts'

/**
 * GET /locked: what must be locked right now. Everything the open session does
 * not cover, which is the whole catalog when nothing is open.
 */
export const locked = base
    .route({ method: 'GET', path: '/locked', operationId: 'locked' })
    .output(
        v.array(
            v.object({
                name: v.string(),
                kind: v.string(),
                groups: v.array(v.string()),
            }),
        ),
    )
    .handler(async ({ context }) => {
        const store = db(context.env)
        const open = await current(store)
        if (open?.wildcard) return []
        const rows = await catalog(store)
        return rows
            .filter((row) => !open?.targets.includes(row.name))
            .map((row) => ({
                name: row.name,
                kind: row.kind,
                groups: row.groups,
            }))
    })
