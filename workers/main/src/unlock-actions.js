// The only unlock route. The server picks the rate; no device identity or apply report is involved.
const out = (body, status = 200, headers = {}) =>
    Response.json(body, {
        status,
        headers: { 'cache-control': 'no-store', ...headers },
    })

async function smallJson(request) {
    if (
        request.headers
            .get('content-type')
            ?.split(';')[0]
            .trim()
            .toLowerCase() !== 'application/json' ||
        !request.body
    )
        return null
    const reader = request.body.getReader()
    const bytes = new Uint8Array(256)
    let size = 0
    try {
        for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            if (size + value.length > bytes.length) {
                await reader.cancel()
                return null
            }
            bytes.set(value, size)
            size += value.length
        }
        const body = JSON.parse(
            new TextDecoder('utf-8', { fatal: true }).decode(
                bytes.subarray(0, size),
            ),
        )
        return body && typeof body === 'object' && !Array.isArray(body)
            ? body
            : null
    } catch {
        return null
    }
}

// GET: the price an unlock would have now. POST {until, rate}: unlock.
export async function handleSessionUnlock(req, { read, run }) {
    if (req.method === 'GET') {
        const { status = 200, ...body } = await read()
        return out(body, status)
    }
    if (req.method !== 'POST')
        return out({ error: 'method_not_allowed' }, 405, { allow: 'GET, POST' })
    const body = await smallJson(req)
    if (!body || Object.keys(body).sort().join() !== 'rate,until')
        return out({ error: 'invalid_request' }, 400)
    const { status, ...result } = await run(body)
    return out(result, status)
}
