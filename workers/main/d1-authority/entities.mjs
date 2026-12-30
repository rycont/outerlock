import { pluckLineFor, pluckLines } from '../src/blocklist.js'
export function entitiesFor(rows, list, open = new Set()) {
    if (open.has('*')) return []
    const result = new Map()
    const put = (id, kind, groups) => {
        const key = kind + '\0' + id
        const all = [
            ...new Set([...(result.get(key)?.groups ?? []), ...groups]),
        ].sort()
        result.set(key, { id, kind, groups: all })
    }
    for (const result of rows) {
        if (open.has(result.id)) continue
        const entry = JSON.parse(result.source_json),
            groups = JSON.parse(result.groups_json),
            name = entry.id.slice(entry.id.indexOf(':') + 1)
        if (entry.kind === 'pkg') put(name, 'Android', groups)
        if (entry.kind === 'tool' && entry.desktop === true)
            put(name, 'CLI', groups)
        if (entry.kind === 'dns' && entry.nextdns === true && !entry.path)
            put(name, 'DNS', [...groups, 'nextdns'])
        if (entry.kind === 'dns' && entry.phone === true)
            put('block https://' + name + (entry.path ?? ''), 'Network', [
                ...groups,
                'curbox',
            ])
        if (entry.kind === 'dns' && Array.isArray(entry.urlRegex)) {
            const ownGroups = groups.filter(
                (group) => !['pluck', 'nextdns', 'curbox'].includes(group),
            )
            for (const pattern of entry.urlRegex)
                put(pattern, 'Network', [...ownGroups, 'url-regex'])
        }
        if (entry.pluck === true)
            for (const line of entry.lines?.length
                ? entry.lines
                : [pluckLineFor(entry)])
                put(line, 'Network', [...groups, 'pluck'])
    }
    const importLine = pluckLines({ ...list, entries: [] })[0]
    if (importLine) put(importLine, 'Network', ['pluck'])
    return [...result.values()].sort(
        (left, right) =>
            left.kind.localeCompare(right.kind) ||
            left.id.localeCompare(right.id),
    )
}
