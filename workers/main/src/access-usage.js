// Read-only per-app foreground-time telemetry for the owner's assistant. NOT billing: nothing here touches the ledger, grants,
// sessions or lock state. The phone reports per-day, per-package foreground milliseconds it computed from UsageEvents; the server keeps
// only those daily totals (no event timestamps, no sessions) for an owner-provisioned number of days.
// No default retention exists: until the owner provisions usageRetentionDays, reports are refused (nothing stored).
const PKG = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/
const DAY = /^\d{4}-\d{2}-\d{2}$/
const DAY_MS = 86_400_000
const STATES = [
    'locked',
    'unlocked_global',
    'partial',
    'transitional',
    'unknown',
]
const AVAIL = [
    'observed',
    'permission_missing',
    'query_returned_null',
    'events_unavailable',
    'unknown',
]
const EVIDENCE = ['device_enforced', 'commanded_only', 'none']
// Schema 2: the phone splits foreground intervals at every lock-state boundary AT EVENT TIME, using its own recorded state timeline
// (device timestamps). states[] is that timeline; buckets[i] are the per-package totals that fell inside states[i]. Nothing here infers a
// state from the current state at upload, and "transitional"/"unknown"/commanded_only time is kept in its own state, never merged.
export function parseUsageReport(right) {
    const bad = (manifest) => {
        throw Object.assign(new Error(manifest), { status: 400 })
    }
    if (!right || right.schema !== 2) bad('unsupported usage schema')
    if (
        typeof right.build !== 'string' ||
        !right.build ||
        right.build.length > 80
    )
        bad('invalid build')
    if (
        typeof right.day !== 'string' ||
        !DAY.test(right.day) ||
        Number.isNaN(Date.parse(right.day + 'T00:00:00Z'))
    )
        bad('invalid day')
    if (typeof right.tz !== 'string' || !right.tz || right.tz.length > 64)
        bad('invalid tz')
    let fmt
    try {
        fmt = new Intl.DateTimeFormat('en-CA', {
            timeZone: right.tz,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
        })
    } catch {
        bad('invalid tz')
    }
    if (
        !Number.isSafeInteger(right.coverageStartMs) ||
        !Number.isSafeInteger(right.coverageEndMs) ||
        right.coverageEndMs <= right.coverageStartMs
    )
        bad('invalid coverage')
    if (right.coverageEndMs - right.coverageStartMs > DAY_MS + 3_600_000)
        bad('coverage longer than a day')
    // The whole coverage must lie inside the claimed local day in the claimed tz, so expiry can rely on coverageStartMs.
    if (
        fmt.format(right.coverageStartMs) !== right.day ||
        fmt.format(right.coverageEndMs - 1) !== right.day
    )
        bad('coverage does not match day/tz')
    if (
        !Array.isArray(right.states) ||
        !right.states.length ||
        right.states.length > 200 ||
        !Array.isArray(right.buckets) ||
        right.buckets.length !== right.states.length
    )
        bad('invalid states/buckets')
    let cursor = right.coverageStartMs
    const states = []
    right.states.forEach((st, index) => {
        if (
            st &&
            st.quality !== undefined &&
            !(
                st.quality === 'heartbeat_two_readbacks_le_10min' &&
                st.evidence === 'device_enforced'
            )
        )
            bad('invalid quality')
        if (
            !st ||
            !STATES.includes(st.state) ||
            !EVIDENCE.includes(st.evidence) ||
            !AVAIL.includes(st.availability)
        )
            bad('invalid state')
        if (
            !Number.isSafeInteger(st.fromMs) ||
            !Number.isSafeInteger(st.toMs) ||
            st.toMs <= st.fromMs
        )
            bad('invalid state range')
        if (st.fromMs !== cursor)
            bad('states must tile the coverage with no gap or overlap') // gaps must be reported as state "unknown"
        cursor = st.toMs
        if (
            (st.state === 'locked' || st.state === 'unlocked_global') &&
            st.evidence === 'none'
        )
            bad('a confirmed state needs evidence')
        if (st.state === 'partial') {
            if (
                typeof st.sessionId !== 'string' ||
                !st.sessionId ||
                st.sessionId.length > 100
            )
                bad('partial needs sessionId')
            if (
                !Array.isArray(st.releasedTargets) ||
                !st.releasedTargets.length ||
                st.releasedTargets.length > 50 ||
                st.releasedTargets.some(
                    (item) =>
                        typeof item !== 'string' || !item || item.length > 120,
                )
            )
                bad('partial needs releasedTargets')
        } else if (
            st.releasedTargets !== undefined &&
            !(
                Array.isArray(st.releasedTargets) &&
                st.releasedTargets.length === 0
            )
        )
            bad('releasedTargets only for partial')
        if (
            st.sessionId !== undefined &&
            (typeof st.sessionId !== 'string' || st.sessionId.length > 100)
        )
            bad('invalid sessionId')
        states.push({
            state: st.state,
            evidence: st.evidence,
            ...(st.quality ? { quality: st.quality } : {}),
            availability: st.availability,
            fromMs: st.fromMs,
            toMs: st.toMs,
            ...(st.sessionId ? { sessionId: st.sessionId } : {}),
            ...(st.state === 'partial'
                ? { releasedTargets: [...new Set(st.releasedTargets)].sort() }
                : {}),
        })
    })
    if (cursor !== right.coverageEndMs) bad('states must end at coverageEnd')
    const buckets = right.buckets.map((bk, index) => {
        if (!Array.isArray(bk) || bk.length > 500) bad('invalid bucket')
        const span = states[index].toMs - states[index].fromMs
        const seen = new Set()
        const totals = []
        let sum = 0
        for (const target of bk) {
            if (
                !target ||
                typeof target.package !== 'string' ||
                target.package.length > 200 ||
                !(target.package === 'android' || PKG.test(target.package))
            )
                bad('invalid package')
            if (
                !Number.isSafeInteger(target.foregroundMs) ||
                target.foregroundMs < 0 ||
                target.foregroundMs > span
            )
                bad('invalid foregroundMs')
            if (seen.has(target.package)) bad('duplicate package')
            seen.add(target.package)
            sum += target.foregroundMs
            if (target.foregroundMs > 0)
                totals.push({
                    package: target.package,
                    foregroundMs: target.foregroundMs,
                })
        }
        // Packages MAY overlap (multi-window: several activities resumed at once), so the per-package sum is not bounded by wall time. Each package alone is.
        // Time that could not be observed carries no totals: "observed with no totals" means none seen, anything else means unknown.
        if (states[index].availability !== 'observed' && sum > 0)
            bad('unobserved interval cannot carry usage')
        return totals.sort(
            (item, other) =>
                other.foregroundMs - item.foregroundMs ||
                item.package.localeCompare(other.package),
        )
    })
    return {
        day: right.day,
        tz: right.tz,
        build: right.build,
        coverageStartMs: right.coverageStartMs,
        coverageEndMs: right.coverageEndMs,
        states,
        buckets,
    }
}
export async function ingestUsage(storage, body, now) {
    const retention = await storage.get('usage:retention-days')
    if (
        !Number.isSafeInteger(retention) ||
        retention < 1 ||
        retention > USAGE_MAX_DAYS
    )
        throw Object.assign(new Error('usage retention not configured'), {
            status: 409,
        })
    const result = parseUsageReport(body)
    return storage.transaction(async (tx) => {
        const idx = (await tx.get('usage:days')) ?? []
        const key = 'usage:day:' + result.day
        const prior = await tx.get(key)
        // A later-covering report for the same day replaces; an older/shorter one never shrinks stored coverage.
        if (prior && prior.coverageEndMs > result.coverageEndMs)
            return {
                ok: true,
                stored: false,
                reason: 'newer report already stored',
            }
        await tx.put({ [key]: { ...result, receivedAt: now } })
        const days = [...new Set([...idx, result.day])].sort()
        const rows = {}
        for (const domain of days)
            rows[domain] =
                domain === result.day
                    ? { ...result, receivedAt: now }
                    : await tx.get('usage:day:' + domain)
        const keep = days.filter(
            (domain) => now < rowExpiryMs(rows[domain], domain, retention),
        )
        const drop = days.filter((domain) => !keep.includes(domain))
        for (const domain of drop) await tx.delete('usage:day:' + domain)
        await tx.put({ 'usage:days': keep })
        return {
            ok: true,
            stored: keep.includes(result.day),
            pruned: drop.length,
            nextExpiryMs: keep.length
                ? Math.min(
                      ...keep.map((domain) =>
                          rowExpiryMs(rows[domain], domain, retention),
                      ),
                  )
                : null,
        }
    })
}
// Expiry is anchored on the validated coverageStartMs (the earliest reported activity): a row is readable only while now < coverageStartMs + N days,
// so no reported activity is ever older than N days (newest rows may be kept a little under N days). A row missing or malformed falls back to the
// earliest plausible start of its date key (UTC-14h, the most extreme offset), never later than the true start.
export function rowExpiryMs(row, day, retention) {
    const start = Number.isSafeInteger(row?.coverageStartMs)
        ? row.coverageStartMs
        : Date.parse(day + 'T00:00:00Z') - 14 * 3_600_000
    return start + retention * DAY_MS
}
export const USAGE_MAX_DAYS = 14 // Hard retention ceiling; used even when configuration is absent or invalid.
export async function usageRetention(storage) {
    const result = await storage.get('usage:retention-days')
    return Number.isSafeInteger(result) &&
        result >= 1 &&
        result <= USAGE_MAX_DAYS
        ? result
        : null
}
export async function usageDayReadable(storage, day, now) {
    const result = await usageRetention(storage)
    if (result === null) return false
    return now < rowExpiryMs(await storage.get('usage:day:' + day), day, result)
}
// Scheduled cleanup, run from the relay alarm: deletes expired days and returns the next expiry time (or null).
export async function pruneUsage(storage, now) {
    const retention = await usageRetention(storage)
    return storage.transaction(async (tx) => {
        const idx = (await tx.get('usage:days')) ?? []
        // Retention missing/invalid: reads and uploads stay closed, but stored rows still expire on the hard 14-day maximum.
        const eff = retention ?? USAGE_MAX_DAYS
        const rows = {}
        for (const domain of idx)
            rows[domain] = await tx.get('usage:day:' + domain)
        const drop = idx.filter(
            (domain) => now >= rowExpiryMs(rows[domain], domain, eff),
        )
        const keep = idx.filter((domain) => !drop.includes(domain))
        for (const domain of drop) await tx.delete('usage:day:' + domain)
        if (drop.length) await tx.put({ 'usage:days': keep })
        return {
            pruned: drop.length,
            next: keep.length
                ? Math.min(
                      ...keep.map((domain) =>
                          rowExpiryMs(rows[domain], domain, eff),
                      ),
                  )
                : null,
        }
    })
}
export async function readUsage(storage, { days = 7, now = Date.now() }) {
    const number = Math.min(
        Math.max(Number.isSafeInteger(days) ? days : 7, 1),
        365,
    )
    const retention = await usageRetention(storage)
    const out = []
    if (retention !== null)
        for (const domain of ((await storage.get('usage:days')) ?? []).slice(
            -number,
        )) {
            const value = await storage.get('usage:day:' + domain)
            if (value && now < rowExpiryMs(value, domain, retention))
                out.push(value)
        }
    return {
        measure:
            'app foreground time reported by the phone (UsageEvents-derived), split by the phone-recorded lock state at event time. Not screen-on time, not DNS activity, not billing. Caveat: a device_enforced span with quality heartbeat_two_readbacks_le_10min is two agreeing phone readbacks at most 10 minutes apart, not continuous physical enforcement proof; a lock or unlock inside that window can be missed.',
        retentionDays: retention,
        days: out,
    }
}
// Analysis helper: per package, per state class. Only device_enforced locked/unlocked/partial time counts as "confirmed"; commanded_only,
// transitional and unknown time stays in separate classes and is never folded into locked/unlocked.
export function usageCoverage(report) {
    const config = { observedMs: 0, unobservedMs: 0, byReason: {} }
    for (const day of report.days)
        for (const st of day.states) {
            const domain = st.toMs - st.fromMs
            if (st.availability === 'observed') config.observedMs += domain
            else {
                config.unobservedMs += domain
                config.byReason[st.availability] =
                    (config.byReason[st.availability] ?? 0) + domain
            }
        }
    return config
}
export function summarizeUsage(report) {
    const acc = {}
    for (const day of report.days)
        day.states.forEach((st, index) => {
            if (st.availability !== 'observed') return // never attribute usage to time we could not observe
            const cls =
                st.state === 'transitional' || st.state === 'unknown'
                    ? st.state
                    : st.evidence === 'device_enforced'
                      ? st.state
                      : st.state + '_commanded_only'
            const key = cls === 'partial' ? 'partial' : cls
            for (const target of day.buckets[index]) {
                acc[target.package] ??= {}
                acc[target.package][key] =
                    (acc[target.package][key] ?? 0) + target.foregroundMs
            }
        })
    return acc
}

// Counts DNS log rows (NextDNS /logs shape) per usage interval, by the log's own timestamp. A DNS request is not app foreground, dwell or
// intent: this is only "how many lookups of this domain, with this status, from this NextDNS device identifier, happened inside this
// interval". The NextDNS profile is shared by every device, so the device field is the only attribution; rows with no device are
// kept as __UNIDENTIFIED__ and never assumed to be the phone. Rows outside the coverage are counted, not assigned.
export function bucketDnsLogs(report, logs) {
    const intervals = report.states.map(() => new Map())
    let outside = 0
    for (const row of logs) {
        const target = Date.parse(row?.timestamp)
        if (!Number.isFinite(target) || typeof row.domain !== 'string') {
            outside++
            continue
        }
        const index = report.states.findIndex(
            (state) => target >= state.fromMs && target < state.toMs,
        )
        if (index < 0) {
            outside++
            continue
        }
        const status = ['default', 'blocked', 'allowed', 'error'].includes(
            row.status,
        )
            ? row.status
            : 'default'
        const device = row.device?.id ?? '__UNIDENTIFIED__'
        const key = row.domain + '\u0000' + status + '\u0000' + device
        intervals[index].set(key, (intervals[index].get(key) ?? 0) + 1)
    }
    return {
        intervals: intervals.map((manifest) =>
            [...manifest]
                .map(([key, count]) => {
                    const [domain, status, device] = key.split('\u0000')
                    return { domain, status, device, count }
                })
                .sort(
                    (left, right) =>
                        right.count - left.count ||
                        left.domain.localeCompare(right.domain) ||
                        left.device.localeCompare(right.device),
                ),
        ),
        outsideCoverage: outside,
    }
}
