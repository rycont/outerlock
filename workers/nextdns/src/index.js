// outerlock-nextdns: the NextDNS layer worker. Owns all NextDNS-specific logic.
// The core worker holds only the unified blocklist + manifest (+rates/ledger);
// this worker reconciles the NextDNS denylist with the desired state computed
// from those KV records: every minute via cron (backstop), and immediately via
// The main Worker uses the private NextDnsDoorbell service after a state change.
// Reconcile is idempotent: setNextDNSBlocked reads the live denylist and only
// writes drift. SYNC_ENABLED=0 runs read-only (computes and records, applies
// nothing) so a fresh deploy can be observed before it starts enforcing.
import { WorkerEntrypoint } from 'cloudflare:workers'
import { setNextDNSBlocked, NextDNSError } from './nextdns.js'
import { getBlocklist, inventoryIds, nextdnsDomains } from './blocklist.js'
import { validateManifest, blockedDomains } from './manifest.js'

const MANIFEST_KV_KEY = 'manifest'
const SYNC_RECORD_KEY = 'nextdns:sync'

async function readManifestState(env) {
    let raw = null
    try {
        raw = await env.LOCK.get(MANIFEST_KV_KEY, 'json')
    } catch {}
    if (!raw) return null
    const validation = validateManifest(raw)
    return validation.error ? null : validation.manifest
}

async function reconcile(env, trigger) {
    const enabled = env.SYNC_ENABLED === '1'
    const record = {
        at: Date.now(),
        trigger,
        enabled,
        applied: false,
        error: null,
    }
    try {
        let domains, blocked
        if (env.AUTHORITY) {
            const response = await fetch(
                'https://outerlock.rycont.workers.dev/locked',
                { headers: { 'cache-control': 'no-cache' } },
            )
            if (!response.ok)
                throw new NextDNSError(
                    'state',
                    'authority projection unavailable',
                    response.status,
                )
            const value = await response.json()
            if (
                !Array.isArray(value) ||
                value.some(
                    (item) =>
                        !item ||
                        typeof item.id !== 'string' ||
                        typeof item.kind !== 'string' ||
                        !Array.isArray(item.groups),
                )
            )
                throw new NextDNSError('state', 'invalid authority projection')
            const rows = (
                await env.AUTHORITY.prepare(
                    "SELECT source_json FROM entities WHERE kind='dns' AND json_extract(source_json,'$.nextdns')=1",
                ).all()
            ).results
            domains = nextdnsDomains({
                entries: rows.map((entry) => JSON.parse(entry.source_json)),
            })
            blocked = value
                .filter(
                    (entry) =>
                        entry.kind === 'DNS' &&
                        entry.groups.includes('nextdns'),
                )
                .map((entry) => entry.id)
            if (blocked.some((domain) => !domains.includes(domain)))
                throw new NextDNSError('state', 'invalid policy targets')
        } else {
            const list = await getBlocklist(env)
            const stored = await readManifestState(env)
            const ids = inventoryIds(list)
            domains = nextdnsDomains(list)
            blocked = blockedDomains(stored, ids, domains)
        }
        record.tracked = domains.length
        record.desiredBlocked = blocked.length
        if (enabled) {
            record.timing = await setNextDNSBlocked(env, blocked, domains)
            record.applied = true
        }
    } catch (error) {
        record.error =
            error instanceof NextDNSError
                ? error.stage + ':' + (error.status ?? '')
                : (error?.name ?? 'unknown')
    }
    if (!env.AUTHORITY)
        try {
            const prior = await env.LOCK.get(SYNC_RECORD_KEY, 'json')
            const sameState =
                prior &&
                [
                    'enabled',
                    'applied',
                    'error',
                    'tracked',
                    'desiredBlocked',
                ].every((key) => prior[key] === record[key])
            // Timestamp, trigger and timing measurements are not policy changes.
            // A 15-minute heartbeat keeps observability at up to 96 routine writes/day.
            if (
                !sameState ||
                !Number.isFinite(prior.at) ||
                record.at - prior.at >= 900_000
            ) {
                await env.LOCK.put(SYNC_RECORD_KEY, JSON.stringify(record))
            }
        } catch {}
    if (env.AUTHORITY && record.applied && trigger === 'cron')
        console.log(
            'D1 NextDNS reconciled',
            record.tracked,
            record.desiredBlocked,
            record.timing?.patched,
        )
    if (record.error)
        console.error('nextdns sync failed', trigger, record.error)
    return record
}

export class NextDnsDoorbell extends WorkerEntrypoint {
    async nudge() {
        const record = await reconcile(this.env, 'doorbell')
        return { ok: !record.error }
    }
}

export default {
    async fetch() {
        return new Response('not found', { status: 404 })
    },
    async scheduled(event, env, ctx) {
        ctx.waitUntil(reconcile(env, 'cron'))
    },
}
