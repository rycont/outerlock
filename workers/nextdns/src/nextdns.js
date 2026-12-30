import denylistOwnership from '../policy/denylist-ownership.json' with { type: 'json' }
const forceInactiveDomains = denylistOwnership.forceInactiveDomains
const NEXTDNS_PROFILE = 'fc5fb9'
// 서버가 만든 고정형 오류만 던진다(단계 + HTTP 상태). 네트워크 예외 등 임의 문구는 이 클래스가 아니다.
export class NextDNSError extends Error {
    constructor(stage, message, status = null) {
        super(message)
        this.stage = stage
        this.status = status
    }
}
async function nextDNSBody(response) {
    if (response.status === 204) return null
    const text = await response.text()
    if (!text) return null
    try {
        return JSON.parse(text)
    } catch {
        return { errors: [{ code: 'invalidJsonResponse' }] }
    }
}
async function nextDNSList(base, env, stage = 'list') {
    const response = await fetch(base, {
        headers: { 'X-Api-Key': env.NEXTDNS_API_KEY },
    })
    const body = await nextDNSBody(response)
    if (!response.ok || body?.errors || !Array.isArray(body?.data))
        throw new NextDNSError(
            stage,
            `NextDNS denylist read failed (${response.status})`,
            response.status,
        )
    return body.data
}
// domains = 추적 중인 잠금 도메인 전체(보통 getTargets(env).nextdns). blocked는 그 중
// 활성화할 부분집합(매니페스트에서 열리지 않은 도메인). 전체 잠금은 blocked=domains,
// 전체 해제는 blocked=빈 집합과 같다.
// KV `targets_nextdns`에 마지막으로 반영한 추적 목록을 남겨, 목록에서 빠진 도메인은
// NextDNS에서도 꺼 준다(목록에서 제거하는 것만으로는 차단이 풀리지 않게).
// 반환값은 측정 구간별 소요(ms)와 호출 수다. 원인 판정이 아니다(어느 호출이 느렸는지는 알려 주지 않는다).
// 구간: listReadMs = 첫 denylist GET(요청~응답 본문 파싱). writePhaseMs = 비활성화/추가/설정 호출 전체(순차).
// verifyReadMs = 검증 GET. functionMs = 이 함수 진입~반환(targets_nextdns KV 읽기/쓰기 포함).
export async function setNextDNSBlocked(env, blocked, domains) {
    if (!Array.isArray(domains) || !domains.length)
        throw new Error('setNextDNSBlocked needs the tracked domain list')
    const t0 = Date.now()
    const timing = {
        listReadMs: 0,
        writePhaseMs: 0,
        verifyReadMs: 0,
        functionMs: 0,
        patched: 0,
        skipped: 0,
        calls: 0,
    }
    const countedFetch = (...args) => {
        timing.calls++
        return fetch(...args)
    }
    const headers = {
        'X-Api-Key': env.NEXTDNS_API_KEY,
        'Content-Type': 'application/json',
    }
    const blockedSet = blocked instanceof Set ? blocked : new Set(blocked)
    // NEXTDNS_API_BASE overrides the API origin for stubbed testing (wrangler dev); production never sets it.
    const base = `${env.NEXTDNS_API_BASE ?? 'https://api.nextdns.io'}/profiles/${NEXTDNS_PROFILE}/denylist`
    let synced = []
    if (env.AUTHORITY) {
        const result = await env.AUTHORITY.prepare(
            "SELECT json_extract(source_json,'$.nextdnsTracked') AS tracked FROM sessions WHERE id='legacy-preservation'",
        ).first()
        if (!result || typeof result.tracked !== 'string')
            throw new NextDNSError(
                'tracked',
                'tracked domain registry unavailable',
            )
        synced = JSON.parse(result.tracked)
    } else {
        try {
            synced = (await env.LOCK.get('targets_nextdns', 'json')) ?? []
        } catch {}
    }
    const stale = synced.filter(
        (domain) =>
            !domains.includes(domain) && !forceInactiveDomains.includes(domain),
    )
    const tList = Date.now()
    let entries = new Map(
        (await nextDNSList(base, env)).map((entry) => [entry.id, entry]),
    )
    timing.calls++
    timing.listReadMs = Date.now() - tList
    const tWrite = Date.now()
    for (const domain of [...forceInactiveDomains, ...stale])
        if (entries.get(domain)?.active) {
            const response = await countedFetch(
                `${base}/${encodeURIComponent(domain)}`,
                {
                    method: 'PATCH',
                    headers,
                    body: JSON.stringify({ active: false }),
                },
            )
            const body = await nextDNSBody(response)
            if (!response.ok || body?.errors)
                throw new NextDNSError(
                    'deactivate',
                    `NextDNS could not deactivate ${domain} (${response.status})`,
                    response.status,
                )
        }
    for (const domain of domains)
        if (!entries.has(domain)) {
            const response = await countedFetch(base, {
                method: 'POST',
                headers,
                body: JSON.stringify({
                    id: domain,
                    active: false,
                }),
            })
            const body = await nextDNSBody(response)
            if (!response.ok || body?.errors)
                throw new NextDNSError(
                    'add',
                    `NextDNS could not add ${domain} (${response.status})`,
                    response.status,
                )
            entries.set(domain, { id: domain, active: false })
        }
    for (const domain of domains) {
        const active = blockedSet.has(domain)
        // 이미 원하는 상태면 호출하지 않는다. 읽은 목록(또는 방금 비활성으로 추가한 항목) 기준이며, 아래 검증 읽기가 최종 확인이다.
        if (entries.get(domain)?.active === active) {
            timing.skipped++
            continue
        }
        const response = await countedFetch(
            `${base}/${encodeURIComponent(domain)}`,
            {
                method: 'PATCH',
                headers,
                body: JSON.stringify({ active }),
            },
        )
        const body = await nextDNSBody(response)
        if (!response.ok || body?.errors)
            throw new NextDNSError(
                'set',
                `NextDNS could not set ${domain} (${response.status})`,
                response.status,
            )
        timing.patched++
    }
    timing.writePhaseMs = Date.now() - tWrite
    const tVerify = Date.now()
    entries = new Map(
        (await nextDNSList(base, env, 'verify-read')).map((entry) => [
            entry.id,
            entry,
        ]),
    )
    timing.calls++
    timing.verifyReadMs = Date.now() - tVerify
    for (const domain of domains)
        if ((entries.get(domain)?.active === true) !== blockedSet.has(domain))
            throw new NextDNSError(
                'verify',
                `NextDNS verification failed for ${domain}`,
            )
    for (const domain of forceInactiveDomains)
        if (entries.get(domain)?.active)
            throw new NextDNSError(
                'verify',
                `NextDNS verification failed: removed lock domain ${domain} is still active`,
            )
    for (const domain of stale)
        if (entries.get(domain)?.active)
            throw new NextDNSError(
                'verify',
                `NextDNS verification failed: stale domain ${domain} is still active`,
            )
    // Keep stale-domain ownership tracking, but do not count order as a change.
    const nextTracked = [...new Set(domains)].sort()
    const priorTracked = [...new Set(synced)].sort()
    if (JSON.stringify(nextTracked) !== JSON.stringify(priorTracked)) {
        if (env.AUTHORITY) {
            const website = await env.AUTHORITY.prepare(
                "UPDATE sessions SET source_json=json_set(source_json,'$.nextdnsTracked',json(?)) WHERE id='legacy-preservation' AND json_extract(source_json,'$.nextdnsTracked')=json(?)",
            )
                .bind(JSON.stringify(nextTracked), JSON.stringify(synced))
                .run()
            if (website.meta.changes !== 1)
                throw new NextDNSError('tracked', 'concurrent registry update')
        } else
            await env.LOCK.put('targets_nextdns', JSON.stringify(nextTracked))
    }
    timing.functionMs = Date.now() - t0
    return timing
}
