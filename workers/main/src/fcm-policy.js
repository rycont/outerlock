import { importPKCS8, SignJWT } from 'jose'

const oauthUrl = 'https://oauth2.googleapis.com/token'
const scope = 'https://www.googleapis.com/auth/firebase.messaging'
const key = 'fcm-lock:v1'
const maxAge = 120_000
const accessCache = new WeakMap()

function senderConfig(value) {
    const config = JSON.parse(value)
    if (
        typeof config?.project_id !== 'string' ||
        !/^[a-z][a-z0-9-]{4,29}$/.test(config.project_id) ||
        !/^[a-zA-Z0-9._-]+@[a-zA-Z0-9.-]+\.iam\.gserviceaccount\.com$/.test(
            config?.client_email,
        ) ||
        typeof config?.private_key !== 'string'
    )
        throw new Error('invalid FCM server configuration')
    return config
}
async function oauthToken(env, config, request, now) {
    const previous = accessCache.get(env)
    if (previous?.expires > now + 60_000) return previous.token
    const seconds = Math.floor(now / 1000)
    const assertion = await new SignJWT({ scope })
        .setProtectedHeader({ alg: 'RS256', typ: 'JWT' })
        .setIssuer(config.client_email)
        .setAudience(oauthUrl)
        .setIssuedAt(seconds)
        .setExpirationTime(seconds + 3600)
        .sign(await importPKCS8(config.private_key, 'RS256'))
    const response = await request(oauthUrl, {
        method: 'POST',
        body: new URLSearchParams({
            grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
            assertion,
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
    })
    if (!response.ok) throw new Error('FCM authorization unavailable')
    const value = await response.json()
    if (
        value?.token_type?.toLowerCase() !== 'bearer' ||
        typeof value?.access_token !== 'string' ||
        value.access_token.length > 8192 ||
        !/^[A-Za-z0-9._~+/-]+=*$/.test(value.access_token) ||
        !Number.isSafeInteger(value.expires_in) ||
        value.expires_in <= 0
    )
        throw new Error('invalid FCM OAuth response')
    accessCache.set(env, {
        token: value.access_token,
        expires: now + Math.min(value.expires_in, 3600) * 1000,
    })
    return value.access_token
}
// Every app subscribes itself to this topic, so the server keeps no device list.
export const FCM_TOPIC = 'outerlock-lock'
export function fcmMessage(priority) {
    return {
        message: {
            topic: FCM_TOPIC,
            data: { type: 'lock_changed', v: '1' },
            android: { priority, ttl: '120s', collapse_key: 'outerlock-lock' },
        },
    }
}
export async function makeFcmSender(env, request = fetch, now = Date.now()) {
    const cfg = senderConfig(env.FCM_SERVICE_ACCOUNT)
    const access = await oauthToken(env, cfg, request, now)
    const endpoint = `https://fcm.googleapis.com/v1/projects/${cfg.project_id}/messages:send`
    return async (priority) => {
        try {
            const resp = await request(endpoint, {
                method: 'POST',
                headers: {
                    authorization: `Bearer ${access}`,
                    'content-type': 'application/json',
                },
                body: JSON.stringify(fcmMessage(priority)),
                redirect: 'error',
                signal: AbortSignal.timeout(5000),
            })
            if (resp.ok) return { result: 'sent', status: resp.status }
            if (resp.status === 401) accessCache.delete(env)
            if (
                resp.status === 429 ||
                (resp.status >= 500 && resp.headers.has('retry-after'))
            ) {
                const after = resp.headers.get('retry-after')
                const ms = /^\d{1,7}$/.test(after ?? '')
                    ? Number(after) * 1000
                    : Math.max(0, Date.parse(after ?? '') - Date.now())
                return {
                    retryAfterMs: Math.max(
                        resp.status === 429 ? 60_000 : 2000,
                        Number.isFinite(ms) ? ms : 0,
                    ),
                }
            }
            let detail = ''
            try {
                detail = (await resp.text()).slice(0, 300)
            } catch {}
            return {
                result:
                    resp.status === 401 ||
                    resp.status === 408 ||
                    resp.status >= 500
                        ? 'retry'
                        : 'rejected',
                status: resp.status,
                error: detail,
            }
        } catch (error) {
            return {
                result: 'retry',
                status: null,
                error: String(error).slice(0, 300),
            }
        }
    }
}

// Dedicated outbox object: its alarm never participates in the lock deadline.
// Each job is a short-lived wake-up signal, not authority for a device to open.
export async function observeFcmPolicy(storage, snapshot, now = Date.now()) {
    await storage.transaction(async (tx) => {
        const prior = await tx.get(key)
        if (
            prior?.snapshot?.locked === snapshot.locked &&
            prior.snapshot.list === snapshot.list
        ) {
            await tx.put(key, { ...prior, observedAt: now, changed: false })
            return
        }
        if (!prior?.snapshot) {
            // The first observation is a baseline, not a change to announce.
            await tx.put(key, { snapshot, observedAt: now, changed: false })
            return
        }
        const pending = prior.job && prior.job.expires > now ? prior.job : null
        // Any change the server sees is a change the phone has to act on, so it
        // goes out as HIGH; a partial open changes the list without flipping the
        // locked flag, and that is still a lock-state change.
        const priority =
            prior.snapshot.locked !== snapshot.locked ||
            prior.snapshot.list !== snapshot.list ||
            pending?.priority === 'HIGH'
                ? 'HIGH'
                : 'NORMAL'
        await tx.put(key, {
            snapshot,
            observedAt: now,
            changed: true,
            job: {
                id: crypto.randomUUID(),
                priority,
                expires: now + maxAge,
                attempts: 0,
            },
        })
        await tx.setAlarm(now + 1)
    })
}

export const LAST_ATTEMPT = 'last-attempt:v1'

export async function readPushState(storage) {
    const current = await storage.get(key)
    const last = await storage.get(LAST_ATTEMPT)
    return {
        observedAt: current?.observedAt ?? null,
        changed: current?.changed ?? null,
        locked: current?.snapshot?.locked ?? null,
        queued: Boolean(current?.job),
        priority: current?.job?.priority ?? null,
        last: last ?? null,
    }
}

export async function deliverFcmPolicy(storage, ports, now = Date.now()) {
    const current = await storage.get(key)
    const job = current?.job
    if (!job) return
    const save = (next, at) =>
        storage.transaction(async (tx) => {
            const seen = await tx.get(key)
            if (seen?.job?.id !== job.id) return
            await tx.put(key, {
                snapshot: seen.snapshot,
                ...(next ? { job: next } : {}),
            })
            if (next) await tx.setAlarm(at)
        })
    if (now >= job.expires) return save(null)
    const postpone = (wait) => {
        const at = now + wait
        return at < job.expires
            ? save({ ...job, attempts: job.attempts + 1 }, at)
            : save(null)
    }
    const backoff = Math.min(30_000, 2000 * 2 ** Math.min(job.attempts, 4))
    let result
    try {
        const send = await ports.sender()
        result = await send(job.priority)
    } catch (error) {
        // A send that never happened is still an answer worth keeping: without
        // this record a broken credential looked exactly like a queued job that
        // nobody had tried to send yet.
        await storage.put(LAST_ATTEMPT, {
            at: now,
            priority: job.priority,
            result: 'error',
            status: null,
            error: String(error).slice(0, 300),
        })
        return postpone(backoff)
    }
    if (result?.retryAfterMs) return postpone(result.retryAfterMs)
    const outcome = typeof result === 'string' ? { result } : result
    await storage.put(LAST_ATTEMPT, {
        at: now,
        priority: job.priority,
        result: outcome?.result ?? null,
        status: outcome?.status ?? null,
        error: outcome?.error ?? null,
    })
    return outcome?.result === 'retry' ? postpone(backoff) : save(null)
}
