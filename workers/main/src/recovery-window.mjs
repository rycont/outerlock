const txKey = (seq) => 'bank:tx:' + String(seq).padStart(12, '0')
// Internal only. The allowlisted assignment map is compiled by the operator;
// neither labels nor dates come from the email or untrusted ledger text.
export async function inspectCourseworkWindow(storage, assignment) {
    if (
        !assignment ||
        !Number.isSafeInteger(assignment.lastKnownNotSubmittedAt) ||
        assignment.lastKnownNotSubmittedAt <= 0 ||
        !/^\d{1,13}$/.test(assignment.id) ||
        !Array.isArray(assignment.tokens) ||
        !assignment.tokens.length ||
        !assignment.tokens.every(
            (state) => typeof state === 'string' && state.trim().length >= 3,
        )
    )
        return { result: 'invalid' }
    return storage.transaction(async (tx) => {
        const start = await tx.get('bank:state')
        if (
            !start ||
            !Number.isSafeInteger(start.seq) ||
            start.seq < 0 ||
            start.seq > 10000
        )
            return { result: 'review_required' }
        const matched = []
        let seq = 0,
            balance = 0,
            ambiguous = 0
        const wanted = new Set(
            assignment.tokens.map((state) =>
                state.normalize('NFKC').toLowerCase(),
            ),
        )
        const idPattern = new RegExp(
            '(^|[^0-9])' + assignment.id + '([^0-9]|$)',
        )
        while (seq < start.seq) {
            const batch = await tx.list({
                prefix: 'bank:tx:',
                start: txKey(seq + 1),
                limit: 64,
            })
            if (!batch.size) return { result: 'review_required' }
            for (const [key, result] of batch) {
                seq++
                if (
                    seq > start.seq ||
                    key !== txKey(seq) ||
                    result?.seq !== seq ||
                    typeof result.id !== 'string' ||
                    !Number.isSafeInteger(result.delta_seconds)
                )
                    return { result: 'review_required' }
                balance += result.delta_seconds
                if (
                    !Number.isSafeInteger(balance) ||
                    result.balance_after_seconds !== balance
                )
                    return { result: 'review_required' }
                if (
                    result.kind !== 'deposit' ||
                    result.seconds !== 1800 ||
                    result.delta_seconds !== 1800
                )
                    continue
                const recordedAt = Date.parse(result.recorded_at)
                if (
                    !Number.isFinite(recordedAt) ||
                    recordedAt >= assignment.lastKnownNotSubmittedAt
                )
                    ambiguous++
                const id = result.id.normalize('NFKC').toLowerCase()
                const text = String(result.reason ?? '')
                    .normalize('NFKC')
                    .toLowerCase()
                if (
                    id === 'deposit:coursework:' + assignment.id ||
                    idPattern.test(id) ||
                    idPattern.test(text)
                )
                    matched.push({ seq, id: result.id, certainty: 'id' })
                else if (
                    [...wanted].some(
                        (state) => id.includes(state) || text.includes(state),
                    )
                )
                    matched.push({ seq, id: result.id, certainty: 'alias' })
            }
        }
        if (balance !== start.balance_seconds)
            return { result: 'review_required' }
        // A no-hit scan alone cannot prove historical absence: old credits may be
        // generic. Never use this helper to mint an absent review automatically.
        if (matched.length === 0 && ambiguous === 0)
            return { result: 'no_post_submission_credit', coveredThrough: seq }
        if (matched.length !== 1 || matched[0].certainty !== 'id')
            return {
                result: 'review_required',
                coveredThrough: seq,
                candidates: matched.length,
            }
        const match = matched[0],
            index = await tx.get('bank:id:' + match.id)
        if (
            !index ||
            index.seq !== match.seq ||
            index.id !== match.id ||
            index.kind !== 'deposit' ||
            index.seconds !== 1800
        )
            return { result: 'review_required' }
        return {
            result: 'found',
            coveredThrough: seq,
            seq: match.seq,
            entryId: match.id,
        }
    })
}

export async function postCourseworkOnce(
    storage,
    assignment,
    clock = Date.now,
) {
    return storage.transaction(async (tx) => {
        const reviewed = await inspectCourseworkWindow(
            { transaction: (fn) => fn(tx) },
            assignment,
        )
        if (reviewed.result === 'found') return { result: 'already_credited' }
        if (reviewed.result !== 'no_post_submission_credit')
            return { result: 'review_required' }
        const st = await tx.get('bank:state'),
            id = 'deposit:coursework:' + assignment.id
        if (
            !st ||
            st.seq !== reviewed.coveredThrough ||
            (await tx.get('bank:id:' + id))
        )
            return { result: 'review_required' }
        const seq = st.seq + 1,
            balance = st.balance_seconds + 1800,
            at = clock()
        if (
            !Number.isSafeInteger(seq) ||
            !Number.isSafeInteger(balance) ||
            !Number.isSafeInteger(at) ||
            at < assignment.lastKnownNotSubmittedAt
        )
            return { result: 'review_required' }
        const result = {
            id,
            kind: 'deposit',
            seconds: 1800,
            delta_seconds: 1800,
            reason: 'Verified coursework submission ' + assignment.id,
            balance_after_seconds: balance,
            seq,
            recorded_at: new Date(at).toISOString(),
        }
        await tx.put({
            'bank:state': { ...st, seq, balance_seconds: balance },
            [txKey(seq)]: result,
            ['bank:id:' + id]: result,
        })
        return { result: 'credited' }
    })
}
