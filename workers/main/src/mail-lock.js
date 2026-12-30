import { isFullOpen } from './manifest.js'

export async function runMailLock({ stored, commit, now = Date.now }) {
    // Preserve the existing mail semantics: only a fully open manifest is closed.
    if (!isFullOpen(stored.open)) return false
    await commit({
        open: [],
        reason: 'locked',
        sessionId: null,
        expiresAt: null,
        enteredAt: now(),
    })
    return true
}
