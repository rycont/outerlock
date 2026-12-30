const allowed = new Set([
    'already_credited',
    'review_required',
    'no_post_submission_credit',
    'unavailable',
])
// Fixed assignment probe. No generic ledger search and no arbitrary metadata.
export async function courseworkStatus(service) {
    try {
        const result = await service.coursework8244409()
        if (!allowed.has(result?.result)) return { result: 'unavailable' }
        return { result: result.result }
    } catch {
        return { result: 'unavailable' }
    }
}
