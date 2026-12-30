// 자체 업데이트 채널. 매니페스트는 KV 키 `releases`에 JSON으로 두고(cf kv keys put으로 갱신),
// 바이너리(APK/데스크톱 tarball)는 R2 버킷 바인딩 RELEASES에서 꺼낸다.
// 매니페스트 형식:
//   { "android": { "versionCode": 30, "versionName": "v30", "url": "/releases/android/outerlock-v30.apk", "sha256": "…", "size": 123 },
//     "desktop": { … }, "publishedAt": "ISO" }
// 앱은 url을 신호판 origin에 붙여 내려받는다.
const pinnedZen = {
    path: '/releases/zen/outerlock-1.1.0.xpi',
    sha256: '1b87402a4c6d020c09f3602db341924c14269313cca84dae9c65f49861337e9d',
    size: 9_968,
}

// Keep the legacy catalog and digest URL working for deployed desktop builds.
const notifyingZen = {
    path: '/releases/zen/outerlock-1.2.0.xpi',
    sha256: '8b8dd67a08127ed4737f4ab4ce535ef3305a32073d6886918d249f684009ca35',
    size: 10_313,
}

// Regex-capable matcher. Opt-in only: deployed clients keep the 1.1.0 and 1.2.0 pins.
const regexZen = {
    path: '/releases/zen/outerlock-1.3.0.xpi',
    sha256: '0c278f6a63fd54a4126bfd02e5ba494421659a4f8231ff8fe4b32b0aee1effc7',
    size: 10_914,
}

// Only final, Mozilla-signed releases go here. The last entry is the bootstrap catalog target.
const zenUpdateOrigin = 'https://outerlock.rycont.workers.dev'
const zenUpdatePath = '/releases/zen/updates.json'
const zenUpdates = [
    {
        versionCode: 10301,
        versionName: '1.3.1',
        path: '/releases/zen/outerlock-1.3.1.xpi',
        sha256: '6f3b028d5035f94b038ebc5700ad39ad5a8f3dbbfbd0cd7a3731e57fa043d41f',
        size: 10944,
    },
]
const latestZen = zenUpdates.at(-1)

export async function handleReleases(request, env, url) {
    if (url.pathname === zenUpdatePath && request.method === 'GET') {
        return Response.json(
            {
                addons: {
                    'outerlock@rycont.dev': {
                        updates: zenUpdates.map((release) => ({
                            version: release.versionName,
                            update_link: `${zenUpdateOrigin}${release.path}?sha256=${release.sha256}`,
                            update_hash: `sha256:${release.sha256}`,
                            applications: {
                                gecko: { strict_min_version: '121.0' },
                            },
                        })),
                    },
                },
            },
            { headers: { 'cache-control': 'no-store' } },
        )
    }
    const pin =
        [notifyingZen, regexZen, ...zenUpdates].find(
            (release) => release.path === url.pathname,
        ) ??
        (url.pathname === pinnedZen.path && url.searchParams.has('sha256')
            ? pinnedZen
            : null)
    if (request.method === 'GET' && pin) {
        const pins = url.searchParams.getAll('sha256')
        if (pins.length !== 1 || pins[0] !== pin.sha256)
            return new Response('unknown release digest', {
                status: 404,
                headers: { 'cache-control': 'no-store' },
            })
        const unavailable = () =>
            new Response('verified release unavailable', {
                status: 503,
                headers: { 'cache-control': 'no-store' },
            })
        try {
            const object = await env.RELEASES?.get(
                pin.path.slice('/releases/'.length),
            )
            if (!object || object.size !== pin.size) return unavailable()
            const bytes = await object.arrayBuffer()
            if (bytes.byteLength !== pin.size) return unavailable()
            const digest = Array.from(
                new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
                (byte) => byte.toString(16).padStart(2, '0'),
            ).join('')
            if (digest !== pin.sha256) return unavailable()
            return new Response(bytes, {
                headers: {
                    'content-type': 'application/x-xpinstall',
                    'cache-control': 'no-store',
                    'X-Outerlock-Verified-Sha256': digest,
                },
            })
        } catch {
            return unavailable()
        }
    }
    if (url.pathname === '/releases/manifest' && request.method === 'GET') {
        const stored = await env.LOCK.get('releases')
        if (!stored)
            return Response.json(
                { ok: false, error: 'no releases yet' },
                { status: 404 },
            )
        let raw
        try {
            raw = JSON.parse(stored)
        } catch {
            return Response.json({ error: 'invalid manifest' }, { status: 503 })
        }
        const safe = {}
        for (const platform of ['android', 'desktop', 'zen']) {
            const item = raw?.[platform]
            if (item == null) continue
            if (
                !Number.isSafeInteger(item.versionCode) ||
                item.versionCode < 1 ||
                typeof item.versionName !== 'string' ||
                !/^[A-Za-z0-9._+-]{1,80}$/.test(item.versionName) ||
                typeof item.url !== 'string' ||
                !new RegExp(`^/releases/${platform}/[A-Za-z0-9._-]+$`).test(
                    item.url,
                ) ||
                !Number.isSafeInteger(item.size) ||
                item.size < 1 ||
                typeof item.sha256 !== 'string' ||
                !/^[0-9a-f]{64}$/i.test(item.sha256)
            )
                return Response.json(
                    { error: 'invalid manifest' },
                    { status: 503 },
                )
            safe[platform] = {
                versionCode: item.versionCode,
                versionName: item.versionName,
                url: item.url,
                sha256: item.sha256,
                size: item.size,
            }
        }
        if (
            typeof raw?.publishedAt === 'string' &&
            Number.isFinite(Date.parse(raw.publishedAt))
        )
            safe.publishedAt = new Date(raw.publishedAt).toISOString()
        const zenVersions = url.searchParams.getAll('zen')
        if (zenVersions.length === 1 && zenVersions[0] === '1.2.0') {
            safe.zen = {
                versionCode: 10200,
                versionName: '1.2.0',
                url: notifyingZen.path,
                sha256: notifyingZen.sha256,
                size: notifyingZen.size,
            }
        } else if (zenVersions.length === 1 && zenVersions[0] === '1.3.0') {
            safe.zen = {
                versionCode: 10300,
                versionName: '1.3.0',
                url: regexZen.path,
                sha256: regexZen.sha256,
                size: regexZen.size,
            }
        } else if (zenVersions.length === 1) {
            const requested = zenVersions[0]
            const release =
                requested === 'latest'
                    ? latestZen
                    : zenUpdates.find((item) => item.versionName === requested)
            if (release) {
                const { versionCode, versionName, path, sha256, size } = release
                safe.zen = { versionCode, versionName, url: path, sha256, size }
            }
        }
        return Response.json(safe, { headers: { 'cache-control': 'no-store' } })
    }
    if (
        request.method === 'GET' &&
        /^\/releases\/zen\/outerlock-(?!1\.1\.0\.xpi$)[^/]+\.xpi$/.test(
            url.pathname,
        )
    ) {
        return new Response('unknown Zen release', { status: 404 })
    }
    // Release binaries are public; clients validate the manifest and artifact.
    // 경로는 정확히 <platform>/<filename> 두 조각만 허용한다.
    const match = url.pathname.match(
        /^\/releases\/([a-z0-9-]+)\/([A-Za-z0-9._-]+)$/,
    )
    if (match && request.method === 'GET') {
        if (!env.RELEASES)
            return new Response('releases storage not bound', { status: 503 })
        const obj = await env.RELEASES.get(`${match[1]}/${match[2]}`)
        if (!obj) return new Response('not found', { status: 404 })
        const headers = new Headers()
        obj.writeHttpMetadata(headers)
        headers.set('etag', obj.httpEtag)
        headers.set('cache-control', 'public, max-age=300')
        return new Response(obj.body, { headers })
    }
    return null
}
