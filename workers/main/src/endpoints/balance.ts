import * as v from 'valibot'
import { base, owner, refuse } from '../auth.ts'
import { ledgerSummary } from '../../d1-authority/compat.mjs'

const entry = (row: any) => {
    const delta = row.delta_seconds ?? row.deltaSeconds ?? 0
    return {
        id: row.id,
        kind: row.kind,
        deltaSeconds: delta,
        reason: row.reason ?? row.evidence ?? '',
        recordedAt: row.recorded_at ?? row.recordedAt ?? null,
        seq: row.seq,
        balanceAfterSeconds:
            row.balance_after_seconds ?? row.balanceAfterSeconds ?? 0,
    }
}

/** GET /balance: the ledger summary the app shows. */
export const balance = base
    .route({ method: 'GET', path: '/balance', operationId: 'balance' })
    .use(owner)
    .output(
        v.object({
            balanceSeconds: v.number(),
            count: v.number(),
            entries: v.array(v.looseObject({ id: v.string() })),
        }),
    )
    .handler(async ({ context }) => {
        if (!context.env.AUTHORITY)
            throw refuse('SERVICE_UNAVAILABLE', 'unavailable')
        const summary = await ledgerSummary(context.env.AUTHORITY)
        return {
            balanceSeconds: summary.balance_seconds,
            count: summary.count,
            entries: summary.entries.map(entry),
        }
    })
