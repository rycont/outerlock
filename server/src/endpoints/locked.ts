import * as valibot from 'valibot'
import { base, device } from '../auth.ts'
import { db } from '../db.ts'
import { catalog, current } from '../state.ts'

/**
 * GET /locked: what must be locked right now. Everything the open session does
 * not cover, which is the whole catalog when nothing is open.
 */
export const locked = base
    .route({
        method: 'GET',
        path: '/locked',
        summary: 'Read the lock list',
        description:
            'What must be locked right now, with the kind and groups the device applies.',
    })
    .use(device)
    .output(
        valibot.array(
            valibot.object({
                name: valibot.string(),
                kind: valibot.string(),
                groups: valibot.array(valibot.string()),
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
