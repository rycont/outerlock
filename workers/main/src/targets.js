// 잠금 대상의 소스는 KV 키 `targets` 하나뿐이다(POST /targets로 갱신). 코드 기본값 폴백은 없다.
// KV 읽기 실패나 값 누락/손상 시에는 TargetsUnavailableError를 던진다. 호출자는 상태를 바꾸지 않고 실패를 드러낸다
// (잠금 쓰기는 NextDNS/상태 변경 전에 중단되고, /lock 읽기는 503으로 클라이언트가 기존 상태를 유지하게 한다).
export class TargetsUnavailableError extends Error {
    constructor(reason) {
        super('lock targets unavailable: ' + reason)
        this.name = 'TargetsUnavailableError'
        this.reason = reason
    }
}

export async function getTargets(env) {
    let stored,
        readError = null
    for (let attempt = 0; attempt < 2; attempt++) {
        try {
            stored = await env.LOCK.get('targets', 'json')
            readError = null
            break
        } catch (error) {
            readError = error
        }
    }
    let reason = null
    if (readError)
        reason = 'KV read failed: ' + (readError?.message ?? 'unknown')
    else if (!stored) reason = 'KV key targets missing'
    else if (
        !Array.isArray(stored.nextdns) ||
        !Array.isArray(stored.pluck) ||
        !stored.nextdns.length ||
        !stored.pluck.length
    )
        reason = 'KV key targets invalid'
    if (reason) {
        console.error(
            'targets unavailable; no fallback, state left unchanged:',
            reason,
        )
        throw new TargetsUnavailableError(reason)
    }
    return {
        nextdns: stored.nextdns,
        pluck: stored.pluck,
        updated: stored.updated ?? null,
    }
}

const DOMAIN_RE =
    /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/
const PLUCK_LINE_RE =
    /^(import [0-9a-f-]{20,40}|(block|allow) (program [A-Za-z0-9_.\/-]{1,100}|\S{1,200}( program [A-Za-z0-9_.\/-]{1,100})?))$/

// body는 { nextdns: [...], pluck: [...] }. 잘못됐으면 { error }.
export function validateTargets(body) {
    if (typeof body !== 'object' || body === null)
        return { error: 'JSON object required' }
    if (!Array.isArray(body.nextdns) || !Array.isArray(body.pluck))
        return { error: 'nextdns and pluck arrays required' }
    const nextdns = [
        ...new Set(
            body.nextdns.map((domain) => String(domain).trim().toLowerCase()),
        ),
    ].filter(Boolean)
    if (!nextdns.length || nextdns.length > 500)
        return { error: 'nextdns needs 1-500 domains' }
    const badDomain = nextdns.find((domain) => !DOMAIN_RE.test(domain))
    if (badDomain) return { error: 'invalid domain: ' + badDomain }
    const pluck = body.pluck.map((line) => String(line).trim()).filter(Boolean)
    if (!pluck.length || pluck.length > 200)
        return { error: 'pluck needs 1-200 lines' }
    const badLine = pluck.find((line) => !PLUCK_LINE_RE.test(line))
    if (badLine) return { error: 'invalid pluck line: ' + badLine }
    return { nextdns, pluck }
}
