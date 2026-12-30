// GET /feature-state/{name}, PUT enables, DELETE disables. The method is the
// state change; no body is read.
import { knownFeature, readFeature } from '../d1-authority/feature-state.mjs'

const out = (body, status = 200) =>
    Response.json(body, {
        status,
        headers: { 'cache-control': 'no-store' },
    })

export async function handleFeatureState(request, url, env, run) {
    const name = url.pathname.startsWith('/feature-state/')
        ? url.pathname.slice('/feature-state/'.length)
        : ''
    if (!name) return out({ error: 'unknown_feature' }, 404)
    if (!knownFeature(name)) return out({ error: 'unknown_feature' }, 404)
    if (!env.AUTHORITY) return out({ error: 'unavailable' }, 503)
    if (request.method === 'GET') {
        const row = await readFeature(env.AUTHORITY, name)
        return row
            ? out({
                  name: row.name,
                  enabled: row.enabled,
                  updatedAt: row.updatedAt,
                  updatedBy: row.updatedBy,
              })
            : out({
                  name,
                  enabled: false,
                  updatedAt: null,
                  updatedBy: 'default',
              })
    }
    if (request.method === 'PUT' || request.method === 'DELETE') {
        if (request.body) await request.body.cancel().catch(() => {})
        const result = await run('session', 'feature', {
            name,
            enabled: request.method === 'PUT',
        })
        const { status = 200, ...body } = result ?? {}
        return out(body, status)
    }
    return out({ error: 'method_not_allowed' }, 405)
}
