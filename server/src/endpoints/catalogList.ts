import * as valibot from 'valibot'
import { base, device } from '../auth.ts'
import { db } from '../db.ts'
import { catalog } from '../state.ts'

/**
 * GET /catalog: everything the server manages, readable by a device with its
 * own secret. The device needs the whole list to know what it may have to
 * release; /locked only names what must be locked right now.
 */
export const catalogList = base
    .route({
        method: 'GET',
        path: '/catalog',
        summary: 'List the catalog',
        description:
            "Everything the server manages, with each entry's kind and groups.",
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
        const rows = await catalog(db(context.env))
        return rows.map((row) => ({
            name: row.name,
            kind: row.kind,
            groups: row.groups,
        }))
    })
