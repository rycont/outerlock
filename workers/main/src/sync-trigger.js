// Only the private service binding may nudge DNS; its minute cron is the fallback.
export function triggerNextdnsSync(env, waitUntil) {
    if (!env.NEXTDNS_SYNC) return
    waitUntil(
        Promise.resolve()
            .then(() => env.NEXTDNS_SYNC.nudge())
            .then((result) => {
                if (!result?.ok) console.error('nextdns reconciliation failed')
            })
            .catch(() => console.error('nextdns doorbell unavailable')),
    )
}
