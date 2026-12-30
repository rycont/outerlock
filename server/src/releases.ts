// Release channel: the publish pipeline drops latest.json into the bucket next
// to the artifacts, and this server reads it from there.
import type { Env } from './db.ts'

const PLATFORMS = ['android', 'desktop', 'zen'] as const

const valid = (item: any, platform: string) =>
    Number.isSafeInteger(item?.versionCode) &&
    item.versionCode >= 1 &&
    typeof item.versionName === 'string' &&
    /^[A-Za-z0-9._+-]{1,80}$/.test(item.versionName) &&
    typeof item.url === 'string' &&
    new RegExp(`^/releases/${platform}/[A-Za-z0-9._-]+$`).test(item.url) &&
    Number.isSafeInteger(item.size) &&
    item.size >= 1 &&
    typeof item.sha256 === 'string' &&
    /^[0-9a-f]{64}$/i.test(item.sha256)

const pick = (item: any) => ({
    versionCode: item.versionCode,
    versionName: item.versionName,
    url: item.url,
    sha256: item.sha256,
    size: item.size,
})

export async function releases(request: Request, env: Env, url: URL) {
    if (request.method !== 'GET') return null
    if (url.pathname === '/releases/manifest') {
        const object = await env.RELEASES?.get('latest.json')
        if (!object)
            return Response.json(
                { ok: false, error: 'no releases yet' },
                { status: 404 },
            )
        let raw: any
        try {
            raw = await object.json()
        } catch {
            return Response.json({ error: 'invalid manifest' }, { status: 503 })
        }
        const safe: Record<string, unknown> = {}
        for (const platform of PLATFORMS) {
            const item = raw?.[platform]
            if (item == null) continue
            if (!valid(item, platform))
                return Response.json(
                    { error: 'invalid manifest' },
                    { status: 503 },
                )
            safe[platform] = pick(item)
        }
        if (
            typeof raw?.publishedAt === 'string' &&
            Number.isFinite(Date.parse(raw.publishedAt))
        )
            safe.publishedAt = new Date(raw.publishedAt).toISOString()
        return Response.json(safe, { headers: { 'cache-control': 'no-store' } })
    }
    // The Zen extension reads its update manifest from here.
    if (url.pathname === '/releases/zen/updates.json') {
        const manifest = await env.RELEASES?.get('latest.json')
        const zen = manifest ? (await manifest.json<any>())?.zen : null
        if (!zen || !valid(zen, 'zen'))
            return Response.json(
                { addons: {} },
                { headers: { 'cache-control': 'no-store' } },
            )
        return Response.json(
            {
                addons: {
                    'outerlock@rycont.dev': {
                        updates: [
                            {
                                version: zen.versionName,
                                update_link: `${url.origin}${zen.url}?sha256=${zen.sha256}`,
                                update_hash: `sha256:${zen.sha256}`,
                                applications: {
                                    gecko: { strict_min_version: '121.0' },
                                },
                            },
                        ],
                    },
                },
            },
            { headers: { 'cache-control': 'no-store' } },
        )
    }
    const match = url.pathname.match(
        /^\/releases\/([a-z0-9-]+)\/([A-Za-z0-9._-]+)$/,
    )
    if (!match) return null
    if (!env.RELEASES)
        return new Response('releases storage not bound', { status: 503 })
    const object = await env.RELEASES.get(`${match[1]}/${match[2]}`)
    if (!object) return new Response('not found', { status: 404 })
    const headers = new Headers()
    object.writeHttpMetadata(headers)
    headers.set('etag', object.httpEtag)
    headers.set('cache-control', 'public, max-age=300')
    return new Response(object.body, { headers })
}
