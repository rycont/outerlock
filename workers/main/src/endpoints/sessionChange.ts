import * as v from 'valibot'
import { answer, base, owner, refuse } from '../auth.ts'
import { sessionMode } from '../../d1-authority/current-shadow.mjs'
import { readAccessWritePrecondition } from '../../d1-authority/authority.mjs'
import { lockAuthority } from '../lock-state.js'
import { lockTag } from '../lock-actions.js'

/**
 * POST /unlock: open until `until`, or close now by asking for an end time that
 * is not in the future. Locking never charges and the price is irrelevant then.
 */
export const sessionChange = base
    .route({ method: 'POST', path: '/unlock', operationId: 'sessionChange' })
    .use(owner)
    .input(v.unknown())
    .output(v.looseObject({}))
    .handler(async ({ input, context }) => {
        const { env } = context
        if (!env.AUTHORITY)
            throw refuse('SERVICE_UNAVAILABLE', 'unavailable')
        if (!input || typeof input !== 'object' || Array.isArray(input))
            throw refuse('BAD_REQUEST', 'invalid_request')
        const body = input as { until?: unknown; rate?: unknown }
        if (Number.isSafeInteger(body.until) && (body.until as number) <= Date.now()) {
            const snapshot = await readAccessWritePrecondition(
                env.AUTHORITY,
                Date.now(),
                sessionMode(env),
            )
            if (snapshot.result !== 'ready')
                throw refuse('SERVICE_UNAVAILABLE', 'unavailable')
            return answer(
                await lockAuthority(env).applyOwnerLock(
                    await lockTag(snapshot.ifCurrent),
                ),
            )
        }
        return answer(
            await lockAuthority(env).applyOwnerUnlock({
                until: body.until,
                rate: body.rate,
            }),
        )
    })
