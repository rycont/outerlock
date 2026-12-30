// READ-ONLY NextDNS access for the owner's periodic review. Only GET requests; never enables, disables, drops or deletes logs
// (PATCH/DELETE are deliberately not implemented). The key stays in env; only whitelisted fields leave this module.
// Settings come from the strict, bounded helper (nextdns-log-settings.js). Log paging is bounded too: 8s per request, 20 pages.
import { bucketDnsLogs } from './access-usage.js'
import { readLogSettings } from './nextdns-log-settings.js'
export { readLogSettings }
const PROFILE = 'fc5fb9'
const MAX_PAGES = 20
async function getLogs(env, params) {
    const url = new URL('https://api.nextdns.io/profiles/' + PROFILE + '/logs')
    for (const [key, value] of Object.entries(params))
        if (value !== undefined) url.searchParams.set(key, String(value))
    try {
        const response = await fetch(url, {
            method: 'GET',
            headers: { 'X-Api-Key': env.NEXTDNS_API_KEY },
            signal: AbortSignal.timeout(8000),
        })
        if (!response.ok)
            throw Object.assign(
                new Error('nextdns read failed ' + response.status),
                { status: 502 },
            )
        const payload = await response.json()
        if (!payload || !Array.isArray(payload.data))
            throw Object.assign(new Error('nextdns logs shape unexpected'), {
                status: 502,
            })
        return payload
    } catch (error) {
        throw error.status
            ? error
            : Object.assign(new Error('nextdns read failed'), { status: 502 })
    }
}
// Counts only. raw=false is the NextDNS default: navigational types only, deduplicated, noise domains dropped, so this is NOT every lookup.
export async function dnsCountsForDay(env, usageDay) {
    const settings = await readLogSettings(env)
    if (!settings.known)
        return { settings, available: false, reason: 'settings_unreadable' }
    if (!settings.enabled)
        return { settings, available: false, reason: 'logging_disabled' }
    if (settings.dropDomain)
        return { settings, available: false, reason: 'domains_not_logged' }
    const rows = []
    let cursor
    let truncated = false
    for (let index = 0; ; index++) {
        if (index >= MAX_PAGES) {
            truncated = true
            break
        }
        const page = await getLogs(env, {
            from: new Date(usageDay.coverageStartMs).toISOString(),
            to: new Date(usageDay.coverageEndMs).toISOString(),
            limit: 1000,
            sort: 'asc',
            cursor,
        })
        rows.push(...page.data)
        cursor = page.meta?.pagination?.cursor
        if (!cursor) break
    }
    const right = bucketDnsLogs(usageDay, rows)
    return {
        settings,
        available: true,
        truncated,
        dedupAndNoiseFiltered: true,
        rows: rows.length,
        ...right,
    }
}
