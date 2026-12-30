import { registerDevice, unregisterDevice } from '../d1-authority/devices.mjs'

const out = (body, status = 200) =>
    Response.json(body, { status, headers: { 'cache-control': 'no-store' } })

export async function handleDevice(request, url, env) {
    if (request.method === 'POST') {
        let body = null
        try {
            body = await request.json()
        } catch {
            return out({ error: 'invalid_request' }, 400)
        }
        const result = await registerDevice(env.AUTHORITY, body ?? {})
        const { status = 200, ...rest } = result
        return out(rest, status)
    }
    if (request.method === 'DELETE') {
        const id = url.searchParams.get('id') ?? ''
        if (!/^dev_[A-Za-z0-9-]{8,64}$/.test(id))
            return out({ error: 'invalid_request' }, 400)
        const result = await unregisterDevice(env.AUTHORITY, id)
        const { status = 200, ...rest } = result
        return out(rest, status)
    }
    return out({ error: 'method_not_allowed' }, 405)
}
