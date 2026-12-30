// One physical DO alarm may carry several deadlines. Every writer takes the
// minimum so a later one cannot postpone an earlier one.
export async function mergeAlarm(storage, at) {
    if (!Number.isSafeInteger(at) || at < 0)
        throw new Error('invalid alarm time')
    const prior = await storage.getAlarm()
    if (prior === null || at < prior) await storage.setAlarm(at)
}
