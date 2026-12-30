// Manifest model: the single lock state. Everything is locked unless named in `open`.
// Full unlock is open ["*"]; partial unlock is an enumerated subset of catalog target ids.
// Fail-safe: any structural problem, unknown target, or expired manifest reads as locked.

export const MANIFEST_SCHEMA = 1
export const FULL = '*'
export const MANIFEST_KV_KEY = 'manifest'
export const RATES_KV_KEY = 'manifest:rates'

export const REASONS = new Set([
    'locked',
    'user',
    'noon-release',
    'social',
    'emergency',
    'partial',
])
// Reasons whose open time is never charged (schedule/assistant-caused).
export const FREE_REASONS = new Set(['locked', 'noon-release'])

const TARGET_ID_RE = /^(dns|pkg|tool):[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/

export function isFullOpen(open) {
    return Array.isArray(open) && open.includes(FULL)
}

// Structural validation of a stored/received manifest. Returns {error} or {manifest}.
export function validateManifest(manifest) {
    if (typeof manifest !== 'object' || manifest === null)
        return { error: 'manifest object required' }
    if (manifest.schema !== MANIFEST_SCHEMA)
        return { error: 'unknown manifest schema' }
    if (!Number.isSafeInteger(manifest.revision) || manifest.revision <= 0)
        return { error: 'invalid revision' }
    const policy = validateManifestPolicy(manifest)
    if (policy.error) return policy
    const { schema, ...rest } = policy.manifest
    return { manifest: { schema, revision: manifest.revision, ...rest } }
}

function validateManifestPolicy(manifest) {
    if (typeof manifest !== 'object' || manifest === null)
        return { error: 'manifest object required' }
    if (manifest.schema !== MANIFEST_SCHEMA)
        return { error: 'unknown manifest schema' }
    if (!Array.isArray(manifest.open)) return { error: 'open must be an array' }
    if (!REASONS.has(manifest.reason)) return { error: 'unknown reason' }
    if (manifest.open.includes(FULL) && manifest.open.length !== 1)
        return { error: 'full open cannot mix with targets' }
    for (const target of manifest.open) {
        if (target === FULL) continue
        if (typeof target !== 'string' || !TARGET_ID_RE.test(target))
            return { error: 'invalid target id' }
    }
    if (
        manifest.expiresAt !== null &&
        (!Number.isSafeInteger(manifest.expiresAt) || manifest.expiresAt < 0)
    )
        return { error: 'invalid expiresAt' }
    if (
        !isFullOpen(manifest.open) &&
        manifest.open.length > 0 &&
        manifest.expiresAt === null
    )
        return { error: 'partial open requires expiresAt' }
    if (
        manifest.sessionId !== null &&
        (typeof manifest.sessionId !== 'string' ||
            !/^[A-Za-z0-9:_-]{1,120}$/.test(manifest.sessionId))
    )
        return { error: 'invalid sessionId' }
    if (!Number.isSafeInteger(manifest.enteredAt) || manifest.enteredAt < 0)
        return { error: 'invalid enteredAt' }
    const open = [...new Set(manifest.open)].sort()
    return {
        manifest: {
            schema: MANIFEST_SCHEMA,
            open,
            reason: manifest.reason,
            sessionId: manifest.sessionId ?? null,
            expiresAt: manifest.expiresAt ?? null,
            enteredAt: manifest.enteredAt,
        },
    }
}

// What a reader enforces. now is the caller's clock; server reads should pass Date.now().
// ANY doubt resolves to the empty set (fully locked).
export function effectiveOpen(manifest, validIds, now = Date.now()) {
    return resolveEffectiveOpen(validateManifest, manifest, validIds, now)
}

export function effectivePolicyOpen(policy, validIds, now = Date.now()) {
    return resolveEffectiveOpen(validateManifestPolicy, policy, validIds, now)
}

function resolveEffectiveOpen(validate, manifest, validIds, now) {
    try {
        const validation = validate(manifest)
        if (validation.error) return []
        const manifest2 = validation.manifest
        if (
            manifest2.expiresAt !== null &&
            Number.isSafeInteger(now) &&
            now >= manifest2.expiresAt
        )
            return []
        if (isFullOpen(manifest2.open)) return [FULL]
        if (!(validIds instanceof Set)) return []
        for (const target of manifest2.open)
            if (!validIds.has(target)) return []
        return manifest2.open
    } catch {
        return []
    }
}

// Rational average of the open targets' rates (his Dec 2 rule: concurrent partial opens
// charge the average, never the highest). The average is over LOGICAL targets, not atomic
// ids: a rates entry may name a `targets` list (e.g. instagram spans dns: and pkg: ids),
// and all its open members count once. Ungrouped ids are singleton logical targets and
// default to 3/5 (the standard partial rate); free targets carry an explicit 0/1.
// Full open is never averaged: user/social 1:1, noon-release free, emergency 2x.
// Emergency multiplies whatever base applies by 2.
export function rateForManifest(manifest, rates = {}) {
    const open = manifest.open
    const emergency = manifest.reason === 'emergency'
    let number, domain
    if (isFullOpen(open)) {
        if (FREE_REASONS.has(manifest.reason)) {
            number = 0
            domain = 1
        } else {
            number = 1
            domain = 1
        }
    } else if (open.length === 0) {
        number = 0
        domain = 1
    } else {
        const valid = (result) =>
            result &&
            Number.isSafeInteger(result.n) &&
            Number.isSafeInteger(result.d) &&
            result.n >= 0 &&
            result.d >= 1
        const grouped = new Map() // group key -> {n,d}
        for (const target of open) {
            let key = null,
                rate = null
            for (const [group, result] of Object.entries(rates)) {
                if (
                    Array.isArray(result?.targets) &&
                    result.targets.includes(target) &&
                    valid(result)
                ) {
                    key = 'group:' + group
                    rate = { n: result.n, d: result.d }
                    break
                }
            }
            if (key === null) {
                const result = rates[target]
                key = 'id:' + target
                rate =
                    valid(result) && !Array.isArray(result.targets)
                        ? { n: result.n, d: result.d }
                        : { n: 3, d: 5 }
            }
            if (!grouped.has(key)) grouped.set(key, rate)
        }
        const rs = [...grouped.values()]
        // average = sum(n_i/d_i)/k with BigInt cross-multiplication, reduced.
        const key = BigInt(rs.length)
        const prod = rs.reduce((left, result) => left * BigInt(result.d), 1n)
        const sum = rs.reduce(
            (left, result) =>
                left + BigInt(result.n) * (prod / BigInt(result.d)),
            0n,
        )
        let num = sum,
            den = key * prod
        const gcd = (dividend, divisor) =>
            divisor === 0n ? dividend : gcd(divisor, dividend % divisor)
        const divisor2 = gcd(num, den)
        num /= divisor2
        den /= divisor2
        if (
            num > BigInt(Number.MAX_SAFE_INTEGER) ||
            den > BigInt(Number.MAX_SAFE_INTEGER)
        )
            throw new Error('rate overflow')
        number = Number(num)
        domain = Number(den)
    }
    if (emergency) number *= 2
    return { numerator: number, denominator: domain }
}

// The valid target inventory, derived from the enforcement sources of truth:
// NextDNS lock domains, playgate packages, desktop tools. A manifest naming
// anything outside this set is invalid (fail-safe to locked).
export function buildInventory({ nextdns = [], packages = [], tools = [] }) {
    const ids = new Set()
    for (const domain of nextdns) ids.add('dns:' + domain)
    for (const pending of packages) ids.add('pkg:' + pending)
    for (const target of tools) ids.add('tool:' + target)
    return ids
}

// DNS domains that stay blocked under this manifest.
export function blockedDomains(
    manifest,
    validIds,
    allDomains,
    now = Date.now(),
) {
    const open = effectiveOpen(manifest, validIds, now)
    if (isFullOpen(open)) return []
    const openDns = new Set(
        open
            .filter((target) => target.startsWith('dns:'))
            .map((target) => target.slice(4)),
    )
    return allDomains.filter((domain) => !openDns.has(domain))
}

// Pluck lines that stay active. A line is dropped when its host (or program, for
// tool rules) is named in the effective open set.
export function activePluckLines(
    manifest,
    validIds,
    pluckLines,
    now = Date.now(),
) {
    const open = effectiveOpen(manifest, validIds, now)
    if (isFullOpen(open)) return []
    if (open.length === 0) return pluckLines
    const openDns = new Set(
        open
            .filter((target) => target.startsWith('dns:'))
            .map((target) => target.slice(4)),
    )
    const openTools = new Set(
        open
            .filter((target) => target.startsWith('tool:'))
            .map((target) => target.slice(5)),
    )
    return pluckLines.filter((line) => {
        if (line.startsWith('import ')) return true // profile import line always stays
        const prog = / program ([A-Za-z0-9_.\/-]+)$/.exec(line)
        if (prog && openTools.has(prog[1])) return false
        const host = /^(?:block|allow) (?:https?:\/\/)?([A-Za-z0-9.-]+)/.exec(
            line,
        )
        if (host && openDns.has(host[1])) return false
        return true
    })
}

// Phone packages that stay gated.
export function gatedPackages(manifest, validIds, packages, now = Date.now()) {
    const open = effectiveOpen(manifest, validIds, now)
    if (isFullOpen(open)) return []
    const openPkg = new Set(
        open
            .filter((target) => target.startsWith('pkg:'))
            .map((target) => target.slice(4)),
    )
    return packages.filter((pending) => !openPkg.has(pending))
}

// Rate table written by the owner: { "<target id or group name>": {n,d,targets?:[ids]} }.
// Strict: integers, 0<=n, d>=1, n/d<=1 (a partial open never costs more than a full open), targets are valid ids.
export function validateRates(result) {
    if (typeof result !== 'object' || result === null || Array.isArray(result))
        return { error: 'rates object required' }
    const out = {}
    const keys = Object.keys(result)
    if (keys.length > 200) return { error: 'too many rate entries' }
    for (const key of keys) {
        if (!/^[A-Za-z0-9][A-Za-z0-9:._-]{0,99}$/.test(key))
            return { error: 'invalid rate key' }
        const entry = result[key]
        if (typeof entry !== 'object' || entry === null)
            return { error: 'invalid rate entry' }
        if (
            !Number.isSafeInteger(entry.n) ||
            !Number.isSafeInteger(entry.d) ||
            entry.n < 0 ||
            entry.d < 1
        )
            return { error: 'invalid rate numbers' }
        if (entry.n > entry.d) return { error: 'rate above 1:1 not allowed' }
        const ent = { n: entry.n, d: entry.d }
        if (entry.targets !== undefined) {
            if (
                !Array.isArray(entry.targets) ||
                entry.targets.length === 0 ||
                entry.targets.length > 50
            )
                return { error: 'invalid targets list' }
            for (const target of entry.targets)
                if (typeof target !== 'string' || !TARGET_ID_RE.test(target))
                    return { error: 'invalid target id in rates' }
            ent.targets = [...new Set(entry.targets)].sort()
        }
        out[key] = ent
    }
    return { rates: out }
}
