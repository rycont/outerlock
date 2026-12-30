import {
    accessValue,
    readAccessWritePrecondition,
    writeAccessState,
} from '../d1-authority/authority.mjs'

export async function lockTag(precondition) {
    const digest = new Uint8Array(
        await crypto.subtle.digest(
            'SHA-256',
            new TextEncoder().encode(precondition),
        ),
    )
    const hex = Array.from(digest, (byte) =>
        byte.toString(16).padStart(2, '0'),
    ).join('')
    return '"' + hex + '"'
}

// The relay runs this under the same write boundary as scheduled, mail and
// unlock changes. The D1 write also compares the observed session.
export async function closeLock(db, ifMatch, now, shadow) {
    const snapshot = await readAccessWritePrecondition(db, now, shadow)
    if (snapshot.result !== 'ready')
        return { status: 503, error: 'unavailable' }
    if ((await lockTag(snapshot.ifCurrent)) !== ifMatch)
        return { status: 412, error: 'state_changed' }
    const outcome = await writeAccessState(
        db,
        accessValue(1, 1, [], now),
        { ifCurrent: snapshot.ifCurrent },
        now,
        shadow,
    )
    if (outcome.result === 'conflict')
        return { status: 412, error: 'state_changed' }
    if (outcome.result !== 'applied' && outcome.result !== 'unchanged')
        return { status: 503, error: 'unavailable' }
    return { status: 200, locked: true, changed: outcome.result === 'applied' }
}

async function hasRequestData(request) {
    if (!request.body) return false
    const reader = request.body.getReader()
    try {
        for (;;) {
            const { done, value } = await reader.read()
            if (done) return false
            if (value.length) {
                await reader.cancel()
                return true
            }
        }
    } finally {
        reader.releaseLock()
    }
}

// The caller has already verified the owner.
export async function handleLock(req, { read, close }) {
    const out = (body, status, headers = {}) =>
        Response.json(body, {
            status,
            headers: { 'cache-control': 'no-store', ...headers },
        })
    if (!['GET', 'POST'].includes(req.method))
        return out({ error: 'method_not_allowed' }, 405, { allow: 'GET, POST' })
    if (req.method === 'GET') {
        const tag = await read()
        return tag
            ? new Response(null, {
                  status: 204,
                  headers: { etag: tag, 'cache-control': 'no-store' },
              })
            : out({ error: 'unavailable' }, 503)
    }
    if (await hasRequestData(req)) return out({ error: 'invalid_request' }, 400)
    const ifMatch = req.headers.get('if-match')
    if (!ifMatch) return out({ error: 'precondition_required' }, 428)
    if (!/^"[0-9a-f]{64}"$/.test(ifMatch))
        return out({ error: 'invalid_precondition' }, 400)
    const { status, ...body } = await close(ifMatch)
    return out(body, status)
}
