// Unified block list: the single source of truth for every blocked target.
// KV key `blocklist`: { schema:1, revision, updated, phoneGroup, entries[] }.
// Every entry carries a kind tag: dns (domain/host rules), pkg (phone packages),
// tool (desktop program names). Per-entry layer flags say where the rule is
// enforced: nextdns (NextDNS denylist), pluck (desktop network rule line),
// phone (Curbox group websites), desktop (tool execution state files).
// Pluck lines that are scoped to a program ("block X program Paseo.bin",
// including wildcard hosts and IP literals) belong to that program's tool
// entry, so entry ids stay plain and unique.
// Entries with a path modifier, or whose flags do not make them individually
// openable, stay out of the manifest inventory, exactly like the pre-unification
// model (openable = dns with nextdns, pkg, tool with desktop).
// No code fallback (12/11 nofallback rule): a missing/invalid KV value throws
// BlocklistUnavailableError; callers fail closed and leave state unchanged.

export const BLOCKLIST_KV_KEY = 'blocklist'
export const PLUCK_IMPORT_LINE = 'import acefaced-dead-beef-cafe-acedeededabe'

export class BlocklistUnavailableError extends Error {
    constructor(reason) {
        super('blocklist unavailable: ' + reason)
        this.name = 'BlocklistUnavailableError'
        this.reason = reason
    }
}

const DOMAIN_RE =
    /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/
const IPV4_RE = /^(\d{1,3}\.){3}\d{1,3}$/
const PATH_RE = /^\/[A-Za-z0-9._~\/-]{0,150}$/
const PKG_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z][A-Za-z0-9_]*)+$/
const TOOL_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/
const PLUCK_LINE_RE =
    /^(import [0-9a-f-]{20,40}|(block|allow) (program [A-Za-z0-9_.\/-]{1,100}|\S{1,200}( program [A-Za-z0-9_.\/-]{1,100})?))$/
// Keep in sync with addons/zen/background.js; expressed as a dedicated Network group.
const URL_REGEX =
    /^\^http(?:s\??)?:\/\/(?:(?:[A-Za-z0-9_~:/%&=,@!#.-]|\\[.*+?^${}()[\]|\\/]))+\$$/
export const TARGET_ID_RE = /^(dns|pkg|tool):[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/

// id -> {kind, name} split. Returns null on malformed ids.
export function splitId(id) {
    if (typeof id !== 'string') return null
    const manifest = /^(dns|pkg|tool):(.+)$/.exec(id)
    if (!manifest) return null
    return { kind: manifest[1], name: manifest[2] }
}

function validUrlRegex(pattern) {
    if (pattern.length > 192) return false
    // Temporarily remove the one allowed unescaped `.*` token for grammar validation.
    const wildcards = pattern.match(/(?<!\\)(?:\\\\)*\.\*/g) || []
    if (wildcards.length > 1) return false
    const structural = pattern.replace(/(?<!\\)((?:\\\\)*)\.\*/, '$1.')
    return URL_REGEX.test(structural)
}

export function validateEntry(entry) {
    if (typeof entry !== 'object' || entry === null)
        return 'entry object required'
    const parts = splitId(entry.id)
    if (!parts || !TARGET_ID_RE.test(entry.id)) return 'invalid entry id'
    if (parts.kind !== entry.kind) return 'id prefix must match kind'
    const flag = (value) => value === undefined || typeof value === 'boolean'
    if (
        !flag(entry.nextdns) ||
        !flag(entry.pluck) ||
        !flag(entry.phone) ||
        !flag(entry.desktop)
    )
        return 'layer flags must be boolean'
    if (entry.kind === 'dns') {
        if (!DOMAIN_RE.test(parts.name) && !IPV4_RE.test(parts.name))
            return 'invalid dns host: ' + parts.name
        if (
            entry.path !== undefined &&
            (typeof entry.path !== 'string' || !PATH_RE.test(entry.path))
        )
            return 'invalid path'
    }
    if (entry.kind === 'pkg' && !PKG_RE.test(parts.name))
        return 'invalid package: ' + parts.name
    if (entry.kind === 'tool' && !TOOL_RE.test(parts.name))
        return 'invalid tool: ' + parts.name
    if (
        entry.urlRegex !== undefined &&
        (entry.kind !== 'dns' ||
            !Array.isArray(entry.urlRegex) ||
            entry.urlRegex.length < 1 ||
            entry.urlRegex.length > 12 ||
            new Set(entry.urlRegex).size !== entry.urlRegex.length ||
            entry.urlRegex.some(
                (pattern) =>
                    typeof pattern !== 'string' || !validUrlRegex(pattern),
            ))
    )
        return 'invalid browser URL regex'
    if (entry.lines !== undefined) {
        if (!Array.isArray(entry.lines) || entry.lines.length > 12)
            return 'lines must be an array of at most 12'
        for (const line of entry.lines)
            if (typeof line !== 'string' || !PLUCK_LINE_RE.test(line))
                return 'invalid raw line: ' + String(line).slice(0, 60)
    }
    return null
}

export function validateBlocklist(doc) {
    if (typeof doc !== 'object' || doc === null)
        return { error: 'blocklist object required' }
    if (doc.schema !== 1) return { error: 'unknown blocklist schema' }
    if (!Number.isSafeInteger(doc.revision) || doc.revision <= 0)
        return { error: 'invalid revision' }
    if (
        !Array.isArray(doc.entries) ||
        doc.entries.length === 0 ||
        doc.entries.length > 1000
    )
        return { error: 'entries must be 1-1000' }
    const seen = new Set()
    const out = []
    let regexCount = 0
    for (const entry of doc.entries) {
        const err = validateEntry(entry)
        if (err) return { error: err }
        regexCount += entry.urlRegex?.length ?? 0
        if (regexCount > 64)
            return { error: 'too many browser URL regex rules' }
        if (seen.has(entry.id))
            return { error: 'duplicate entry id: ' + entry.id }
        seen.add(entry.id)
        const clean = { id: entry.id, kind: entry.kind }
        for (const key of [
            'nextdns',
            'pluck',
            'phone',
            'desktop',
            'path',
            'lines',
            'urlRegex',
        ])
            if (entry[key] !== undefined) clean[key] = entry[key]
        out.push(clean)
    }
    const phoneGroup =
        typeof doc.phoneGroup === 'string' && doc.phoneGroup.length <= 120
            ? doc.phoneGroup
            : null
    return {
        list: {
            schema: 1,
            revision: doc.revision,
            updated: typeof doc.updated === 'string' ? doc.updated : null,
            phoneGroup,
            entries: out,
        },
    }
}

export async function getBlocklist(env) {
    if (env.AUTHORITY) {
        const rs = await env.AUTHORITY.batch([
            env.AUTHORITY.prepare(
                "SELECT source_json FROM sessions WHERE id='legacy-preservation'",
            ),
            env.AUTHORITY.prepare(
                'SELECT source_json FROM entities ORDER BY rowid',
            ),
        ])
        const metadata = JSON.parse(rs[0].results[0].source_json).blocklist
        const validation = validateBlocklist({
            ...metadata,
            entries: rs[1].results.map((result) =>
                JSON.parse(result.source_json),
            ),
        })
        if (validation.error)
            throw new BlocklistUnavailableError(validation.error)
        return validation.list
    }
    let stored,
        readError = null
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            stored = await env.LOCK.get(BLOCKLIST_KV_KEY, 'json')
            readError = null
            break
        } catch (error) {
            readError = error
        }
    }
    let reason = null
    if (readError)
        reason = 'KV read failed: ' + (readError?.message ?? 'unknown')
    else if (!stored) reason = 'KV key blocklist missing'
    else {
        const validation = validateBlocklist(stored)
        if (validation.error)
            reason = 'KV key blocklist invalid: ' + validation.error
        else return validation.list
    }
    console.error(
        'blocklist unavailable; no fallback, state left unchanged:',
        reason,
    )
    throw new BlocklistUnavailableError(reason)
}

// Monotonic revision bump (same rule as writeManifestState), then validate and store.
export async function writeBlocklist(env, list) {
    if (env.AUTHORITY) throw new Error('D1 catalog writer unavailable')
    const revision = Math.max(Date.now(), (list.revision ?? 0) + 1)
    const validation = validateBlocklist({
        ...list,
        revision,
        updated: new Date().toISOString(),
    })
    if (validation.error)
        throw new Error(
            'refusing to store invalid blocklist: ' + validation.error,
        )
    await env.LOCK.put(BLOCKLIST_KV_KEY, JSON.stringify(validation.list))
    return validation.list
}

// --- Projections: how each enforcement surface sees the unified list. ---

// Manifest inventory: individually openable targets, same set as the legacy
// buildInventory(nextdns ∪ playgate.packages ∪ TOOLS).
export function inventoryIds(list) {
    const ids = new Set()
    for (const entry of list.entries) {
        if (entry.kind === 'pkg') ids.add(entry.id)
        else if (entry.kind === 'dns' && entry.nextdns === true && !entry.path)
            ids.add(entry.id)
        else if (entry.kind === 'tool' && entry.desktop === true)
            ids.add(entry.id)
    }
    return ids
}

export function nextdnsDomains(list) {
    return list.entries
        .filter(
            (entry) =>
                entry.kind === 'dns' && entry.nextdns === true && !entry.path,
        )
        .map((entry) => splitId(entry.id).name)
}

// The canonical pluck line for an entry without preserved raw lines.
export function pluckLineFor(entry) {
    const name = splitId(entry.id).name
    if (entry.kind === 'tool') return 'block program ' + name
    if (entry.path) return 'block https://' + name + entry.path
    return 'block https://' + name
}

export function pluckLines(list) {
    const lines = [PLUCK_IMPORT_LINE]
    for (const entry of list.entries) {
        if (entry.pluck !== true) continue
        if (entry.kind !== 'dns' && entry.kind !== 'tool') continue
        if (Array.isArray(entry.lines) && entry.lines.length)
            lines.push(...entry.lines)
        else lines.push(pluckLineFor(entry))
    }
    return lines
}

export function playgateProjection(list) {
    return {
        group: list.phoneGroup,
        packages: list.entries
            .filter((entry) => entry.kind === 'pkg')
            .map((entry) => splitId(entry.id).name),
        websites: list.entries
            .filter((entry) => entry.kind === 'dns' && entry.phone === true)
            .map((entry) => splitId(entry.id).name + (entry.path ?? '')),
        updated: list.updated,
    }
}

export function desktopTools(list) {
    return list.entries
        .filter((entry) => entry.kind === 'tool' && entry.desktop === true)
        .map((entry) => splitId(entry.id).name)
}

// Legacy {nextdns, pluck} shape for GET /targets.
export function targetsProjection(list) {
    return {
        nextdns: nextdnsDomains(list),
        pluck: pluckLines(list),
        updated: list.updated,
    }
}

// --- Translators: legacy write shapes -> unified entries. ---

// One pluck line -> entry mutation, or null for the import line.
export function pluckLineToEntry(line) {
    if (!PLUCK_LINE_RE.test(line))
        return { error: 'invalid pluck line: ' + line }
    if (line.startsWith('import ')) return null
    const allow = line.startsWith('allow ')
    let body = line.replace(/^(block|allow) /, '')
    const progMatch = /^(.*) program ([A-Za-z0-9_.\/-]{1,100})$/.exec(body)
    let program
    if (progMatch) {
        body = progMatch[1]
        program = progMatch[2]
    }
    if (body === '') return { error: 'invalid pluck line: ' + line }
    if (body.startsWith('program ')) {
        // "(block|allow) program <name>" — a pure program rule is a tool.
        const name = body.slice('program '.length)
        if (!TOOL_RE.test(name))
            return { error: 'invalid program rule: ' + line }
        return { entry: { id: 'tool:' + name, kind: 'tool', pluck: true } }
    }
    if (program) {
        // Host/IP/wildcard rule scoped to a program: attach the raw line to the
        // program's tool entry so exotic shapes survive round-trips.
        if (!TOOL_RE.test(program))
            return { error: 'invalid program name: ' + line }
        return {
            entry: {
                id: 'tool:' + program,
                kind: 'tool',
                pluck: true,
                lines: [line],
            },
        }
    }
    let host = body,
        path
    const scheme = /^https?:\/\//.exec(host)
    if (scheme) host = host.slice(scheme[0].length)
    const slash = host.indexOf('/')
    if (slash >= 0) {
        path = host.slice(slash)
        host = host.slice(0, slash)
    }
    if (!DOMAIN_RE.test(host) && !IPV4_RE.test(host))
        return { error: 'invalid pluck host: ' + line }
    const entry = { id: 'dns:' + host, kind: 'dns', pluck: true }
    if (path) entry.path = path
    // Preserve the raw line when it is not the canonical form (scheme-less
    // hosts, allow rules, ...), so the projection stays byte-faithful.
    const canonical = 'block https://' + host + (path ?? '')
    if (!allow && line !== canonical) entry.lines = [line]
    if (allow) entry.lines = [line]
    return { entry }
}

function mergeEntry(entries, incoming) {
    const key = (entry) => entry.id + '|' + (entry.path ?? '')
    const existing = entries.find((entry) => key(entry) === key(incoming))
    if (!existing) {
        entries.push(incoming)
        return
    }
    if (incoming.nextdns) existing.nextdns = true
    if (incoming.pluck) existing.pluck = true
    if (incoming.phone) existing.phone = true
    if (incoming.desktop) existing.desktop = true
    if (incoming.lines) {
        existing.lines = existing.lines ?? []
        for (const line of incoming.lines)
            if (!existing.lines.includes(line)) existing.lines.push(line)
    }
}

// POST /targets translation: the posted nextdns+pluck lists replace all dns and
// pluck-derived tool entries; pkg entries and desktop-only tools stay untouched.
export function entriesFromTargets(currentEntries, nextdns, pluckLinesInput) {
    const fresh = []
    for (const line of pluckLinesInput) {
        const parsed = pluckLineToEntry(line)
        if (parsed === null) continue
        if (parsed.error) return { error: parsed.error }
        mergeEntry(fresh, parsed.entry)
    }
    for (const domain of nextdns) {
        mergeEntry(fresh, { id: 'dns:' + domain, kind: 'dns', nextdns: true })
    }
    const kept = currentEntries.filter(
        (entry) =>
            entry.kind === 'pkg' ||
            (entry.kind === 'tool' && entry.pluck !== true),
    )
    return { entries: [...kept, ...fresh] }
}

// PUT /playgate translation: replace pkg entries and phone websites; keep the rest.
export function entriesFromPlaygate(currentEntries, packages, websites) {
    const kept = currentEntries.filter(
        (entry) =>
            !(entry.kind === 'pkg') &&
            !(entry.kind === 'dns' && entry.phone === true),
    )
    const entries = [...kept]
    for (const pending of packages)
        entries.push({ id: 'pkg:' + pending, kind: 'pkg' })
    for (const website of websites) {
        const text = String(website)
        const host = text.split('/')[0]
        const path = text.includes('/')
            ? text.slice(text.indexOf('/'))
            : undefined
        const existing = entries.find(
            (entry) =>
                entry.id === 'dns:' + host &&
                (entry.path ?? undefined) === path,
        )
        if (existing) {
            existing.phone = true
            continue
        }
        const entry2 = { id: 'dns:' + host, kind: 'dns', phone: true }
        if (path) entry2.path = path
        entries.push(entry2)
    }
    return { entries }
}
