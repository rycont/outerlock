import * as valibot from 'valibot'
import { asc, gte } from 'drizzle-orm'
import { auth, base } from '../auth.ts'
import { db } from '../db.ts'
import { healthRecords } from '../schema.ts'

/** How far back the phone is given records. Every sync asks again and Health
 * Connect drops the ones it already has, so no cursor is stored anywhere. */
const WINDOW_MS = 30 * 24 * 60 * 60 * 1000

/** GET /health-record: what he ate and drank in the last thirty days. */
export const healthRecordList = base
    .route({
        method: 'GET',
        path: '/health-record',
        summary: 'List meals and drinks',
        description:
            'Returns the last thirty days of records, oldest first. The phone asks on every sync and writes the ones Health Connect does not have; the record id is what Health Connect deduplicates by.',
    })
    .use(auth)
    .output(
        valibot.array(
            valibot.object({
                id: valibot.string(),
                kind: valibot.string(),
                at: valibot.number(),
                until: valibot.nullable(valibot.number()),
                label: valibot.string(),
                meal: valibot.nullable(valibot.string()),
                kcal: valibot.nullable(valibot.number()),
                sugarGrams: valibot.nullable(valibot.number()),
                beverage: valibot.nullable(valibot.string()),
                alcoholGrams: valibot.nullable(valibot.number()),
                drinks: valibot.nullable(valibot.number()),
                note: valibot.nullable(valibot.string()),
            }),
        ),
    )
    .handler(async ({ context }) => {
        const rows = await db(context.env)
            .select()
            .from(healthRecords)
            .where(gte(healthRecords.at, Date.now() - WINDOW_MS))
            .orderBy(asc(healthRecords.at))
            .all()
        return rows.map((row) => ({
            id: row.id,
            kind: row.kind,
            at: row.at,
            until: row.until,
            label: row.label,
            meal: row.meal,
            kcal: row.kcal,
            sugarGrams: row.sugarGrams,
            beverage: row.beverage,
            alcoholGrams: row.alcoholGrams,
            drinks: row.drinks,
            note: row.note,
        }))
    })
