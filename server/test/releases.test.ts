import { describe, expect, it } from 'vitest'
import { releases } from '../src/releases.ts'

const manifest = {
    android: {
        versionCode: 61,
        versionName: 'v61',
        url: '/releases/android/outerlock-v61.apk',
        sha256: 'a'.repeat(64),
        size: 12,
        ignored: 'private',
    },
    zen: {
        versionCode: 10301,
        versionName: '1.3.1',
        url: '/releases/zen/outerlock-1.3.1.xpi',
        sha256: 'b'.repeat(64),
        size: 34,
    },
    ignored: 'private',
}

const env = (stored: unknown = manifest) =>
    ({
        RELEASES: {
            get: async (key: string) => {
                if (key === 'latest.json')
                    return stored === null
                        ? null
                        : { json: async () => stored }
                if (key === 'android/outerlock-v61.apk')
                    return {
                        size: 12,
                        httpEtag: '"etag"',
                        writeHttpMetadata: (headers: Headers) =>
                            headers.set('content-type', 'application/vnd.android.package-archive'),
                        body: new Response('apk').body,
                    }
                return null
            },
        },
    }) as any

const call = (path: string, bound: any = env()) =>
    releases(new Request('https://outerlock.rycont.workers.dev' + path), bound, new URL('https://outerlock.rycont.workers.dev' + path))

describe('releases', () => {
    it('answers the manifest with only the fields a client needs', async () => {
        const response = await call('/releases/manifest')
        const body = (await response!.json()) as any
        expect(body.android).toEqual({
            versionCode: 61,
            versionName: 'v61',
            url: '/releases/android/outerlock-v61.apk',
            sha256: 'a'.repeat(64),
            size: 12,
        })
        expect(body.ignored).toBeUndefined()
    })

    it('refuses a manifest that points outside its platform', async () => {
        const response = await call(
            '/releases/manifest',
            env({ android: { ...manifest.android, url: '/releases/zen/x.xpi' } }),
        )
        expect(response!.status).toBe(503)
    })

    it('accepts a slot that points at the channel its artifact lives in', async () => {
        const response = await call(
            '/releases/manifest',
            env({ android: { ...manifest.android, url: '/releases/android-runtime/outerlock-147-a.so' } }),
        )
        expect(response!.status).toBe(200)
    })

    it('serves the slots the catalog names, not a fixed list', async () => {
        const signed = {
            'android-arm64': { ...manifest.android, url: '/releases/android-runtime/outerlock-147-a.so' },
            'android-shell-apk': { ...manifest.android, url: '/releases/android-shell/outerlock-146-b.apk' },
            'linux-x86_64': { ...manifest.android, url: '/releases/linux-runtime/outerlock-147-c.elf' },
            zen: manifest.zen,
        }
        const response = await call('/releases/manifest', env(signed))
        const body = (await response!.json()) as any
        expect(response!.status).toBe(200)
        expect(Object.keys(body).sort()).toEqual(
            ['android-arm64', 'android-shell-apk', 'linux-x86_64', 'zen'])
    })

    it('answers 404 before anything is published', async () => {
        expect((await call('/releases/manifest', env(null)))!.status).toBe(404)
    })

    it('streams an artifact from the bucket', async () => {
        const response = await call('/releases/android/outerlock-v61.apk')
        expect(response!.headers.get('content-type')).toBe('application/vnd.android.package-archive')
        expect(response!.headers.get('etag')).toBe('"etag"')
    })

    it('answers 404 for a path the bucket does not hold', async () => {
        expect((await call('/releases/android/missing.apk'))!.status).toBe(404)
    })

    it('derives the zen update manifest from the stored one', async () => {
        const response = await call('/releases/zen/updates.json')
        const body = (await response!.json()) as any
        const update = body.addons['outerlock@rycont.dev'].updates[0]
        expect(update.version).toBe('1.3.1')
        expect(update.update_link).toContain('sha256=' + 'b'.repeat(64))
    })

    it('leaves other paths to the caller', async () => {
        expect(await call('/locked')).toBeNull()
    })
})
