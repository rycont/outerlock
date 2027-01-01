// Release channel: the publish pipeline drops latest.json into the bucket next
// to the artifacts, and this server reads it from there.
import type { Env } from './db.ts'

// Channels an artifact may really live in. A slot names what it is; the address
// names where the bytes are, and those are not the same word: a runtime slot
// points at android-runtime/ or linux-runtime/, the install APK at android-shell/.
const CHANNELS = new Set([
    'android-runtime',
    'android-shell',
    'linux-runtime',
    'android',
    'desktop',
    'linux',
    'zen',
])

const channelOf = (url: string) => url.split('/')[2] ?? ''

const valid = (item: any, slot: string) =>
    Number.isSafeInteger(item?.versionCode) &&
    item.versionCode >= 1 &&
    typeof item.versionName === 'string' &&
    /^[A-Za-z0-9._+-]{1,80}$/.test(item.versionName) &&
    typeof item.url === 'string' &&
    /^\/releases\/[a-z0-9-]+\/[A-Za-z0-9._-]+$/.test(item.url) &&
    CHANNELS.has(channelOf(item.url)) &&
    // The extension is not a runtime: a slot that is not the extension must not
    // point at it, and the extension must not point anywhere else.
    (channelOf(item.url) === 'zen') === (slot === 'zen') &&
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
        // Every slot the catalog names is served: the catalog is written from the
        // signed document, so its slots are the release's own names and a fixed
        // list here would silently drop the ones it does not know.
        const safe: Record<string, unknown> = {}
        for (const platform of Object.keys(raw ?? {})) {
            const item = raw?.[platform]
            // Anything that is not a slot (a timestamp, a stray note) is not
            // served and not a reason to refuse the catalog; a slot-shaped entry
            // that does not hold up still stops the answer.
            if (item == null || typeof item !== 'object') continue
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
