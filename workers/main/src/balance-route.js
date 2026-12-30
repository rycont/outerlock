// GET /balance reads the ledger summary; POST /balance appends one entry.
import { ledgerSummary } from '../d1-authority/compat.mjs'
import { appendOwnerBalance } from '../d1-authority/balance.mjs'

const out = (body, status = 200) =>
    Response.json(body, { status, headers: { 'cache-control': 'no-store' } })

async function readJson(request) {
    try {
        const body = await request.json()
        return body && typeof body === 'object' && !Array.isArray(body)
            ? body
            : null
    } catch {
        return null
    }
}

function entry(row) {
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

export async function handleBalance(request, env) {
    if (!env.AUTHORITY) return out({ error: 'unavailable' }, 503)
    if (request.method === 'GET') {
        const summary = await ledgerSummary(env.AUTHORITY)
        return out({
            balanceSeconds: summary.balance_seconds,
            count: summary.count,
            entries: summary.entries.map(entry),
        })
    }
    if (request.method === 'POST') {
        const body = await readJson(request)
        if (!body) return out({ error: 'invalid_request' }, 400)
        const result = await appendOwnerBalance(env.AUTHORITY, body)
        const { status = 200, ...rest } = result
        return out(rest, status)
    }
    return out({ error: 'method_not_allowed' }, 405)
}
