// The DNS half of the lock: every entity of kind dns is blocked in the NextDNS
// profile exactly while the open session does not cover it.
import { db, type Env } from './db.ts'
import { catalog, current } from './state.ts'

const PROFILE = 'fc5fb9'

const api = (env: Env, path = '') =>
    `${env.NEXTDNS_API_BASE ?? 'https://api.nextdns.io'}/profiles/${PROFILE}/denylist${path}`

async function list(env: Env) {
    const response = await fetch(api(env), {
        headers: { 'X-Api-Key': env.NEXTDNS_API_KEY ?? '' },
    })
    if (!response.ok)
        throw new Error(
            `nextdns list ${response.status}: ${await response.text()}`,
        )
    const body = (await response.json()) as {
        data?: { id: string; active: boolean }[]
    }
    return body.data ?? []
}

async function set(env: Env, domain: string, active: boolean) {
    const headers = {
        'X-Api-Key': env.NEXTDNS_API_KEY ?? '',
        'content-type': 'application/json',
    }
    const response = await fetch(api(env, `/${encodeURIComponent(domain)}`), {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ active }),
    })
    if (response.ok) return
    // A catalog domain that was never in the profile has no entry to patch, so a
    // block has to be created. An unblock has nothing to do either way.
    if (response.status === 404 && active) {
        const created = await fetch(api(env), {
            method: 'POST',
            headers,
            body: JSON.stringify({ id: domain, active: true }),
        })
        if (!created.ok)
            throw new Error(
                `nextdns ${domain} create ${created.status}: ${await created.text()}`,
            )
        return
    }
    if (response.status === 404) return
    throw new Error(
        `nextdns ${domain} ${response.status}: ${await response.text()}`,
    )
}

/**
 * Reconcile the denylist with the current lock state. Idempotent.
 *
 * Only the catalog's domains are managed here. The profile also carries his
 * own permanent blocks, which stay blocked whether or not anything is open, so
 * an entry the catalog does not name is never touched.
 *
 * With NEXTDNS_DRYRUN=1 it works out the same diff, logs it and writes nothing,
 * so the block list can be compared against the catalog before it changes shape.
 */
export async function sync(env: Env) {
    if (!env.NEXTDNS_API_KEY) return
    const store = db(env)
    const open = await current(store)
    const domains = (await catalog(store)).filter((row) => row.kind === 'dns')
    const blocked = new Set(
        open?.wildcard
            ? []
            : domains
                  .filter((row) => !open?.targets.includes(row.name))
                  .map((row) => row.name),
    )
    const live = await list(env)
    const changes: { domain: string; active: boolean }[] = []
    for (const domain of domains) {
        const want = blocked.has(domain.name)
        const now = live.find((row) => row.id === domain.name)?.active === true
        if (want !== now) changes.push({ domain: domain.name, active: want })
    }
    if (env.NEXTDNS_DRYRUN === '1') {
        console.log(
            'nextdns dry run',
            JSON.stringify({
                changes,
                tracked: domains.length,
                live: live.length,
            }),
        )
        return changes
    }
    for (const change of changes) await set(env, change.domain, change.active)
    return changes
}
