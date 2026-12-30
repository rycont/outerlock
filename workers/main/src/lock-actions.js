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

// 마지막 잠금 쓰기의 측정값(구간별 ms, 호출 수, 실패 여부). 잠금 상태와 별개의 KV 키이며
// 원인 판정이 아니라 측정 기록이다. 단일 KV 키 덮어쓰기이고 waitUntil로 비동기 기록하므로
// "요청 순서상 마지막"이 아니라 "기록이 마지막으로 끝난 것"이 남는다(최선 노력).
// 실패 기록에는 임의 예외 문구를 남기지 않는다: 단계(stage)와 HTTP 상태만.
export async function recordLastSet(env, record) {
    await env.LOCK.put('last_set', JSON.stringify(record))
}
