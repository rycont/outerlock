// READ-ONLY: one bounded GET to the NextDNS profile; returns only logging settings. No writes, no log rows.
const PROFILE = 'fc5fb9'
const unknown = (reason) => ({ known: false, reason })
export async function readLogSettings(
    env,
    fetchImpl = fetch,
    timeoutMs = 5000,
) {
    if (!env?.NEXTDNS_API_KEY) return unknown('credential_unavailable')
    let result, payload
    try {
        result = await fetchImpl(`https://api.nextdns.io/profiles/${PROFILE}`, {
            method: 'GET',
            headers: { 'X-Api-Key': env.NEXTDNS_API_KEY },
            signal: AbortSignal.timeout(timeoutMs),
        })
        if (!result.ok) return unknown('http_' + result.status)
        payload = await result.json()
    } catch {
        return unknown('network_or_parse_error')
    }
    const line = payload?.data?.settings?.logs
    if (!line || typeof line !== 'object') return unknown('no_logs_section')
    const domain = line.drop
    if (
        typeof line.enabled !== 'boolean' ||
        !domain ||
        typeof domain !== 'object' ||
        typeof domain.ip !== 'boolean' ||
        typeof domain.domain !== 'boolean' ||
        !Number.isSafeInteger(line.retention) ||
        typeof line.location !== 'string'
    )
        return unknown('unexpected_shape')
    return {
        known: true,
        enabled: line.enabled,
        dropIp: domain.ip,
        dropDomain: domain.domain,
        retentionSeconds: line.retention,
        location: line.location,
    }
}
