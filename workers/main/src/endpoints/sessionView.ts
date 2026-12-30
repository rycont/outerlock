import * as v from 'valibot'
import { answer, base, owner, refuse } from '../auth.ts'
import { sessionMode } from '../../d1-authority/current-shadow.mjs'
import { syncPolicyProjection } from '../../d1-authority/compat.mjs'
import { readOpenTargetsProjection } from '../../d1-authority/locked-projection.mjs'
import { isFullOpen } from '../manifest.js'
import { lockAuthority } from '../lock-state.js'

/** GET /unlock: the session view the older clients read. */
export const sessionView = base
    .route({ method: 'GET', path: '/unlock', operationId: 'sessionView' })
    .use(owner)
    .output(
        v.object({
            locked: v.boolean(),
            relockAt: v.nullable(v.number()),
            remainingMs: v.nullable(v.number()),
            rate: v.number(),
            fullOpenUntil: v.nullable(v.number()),
            targets: v.array(v.looseObject({ expiresAt: v.number() })),
            asOf: v.number(),
        }),
    )
    .handler(async ({ context }) => {
        const { env } = context
        if (!env.AUTHORITY)
            throw refuse('SERVICE_UNAVAILABLE', 'unavailable')
        const now = Date.now()
        const terms = await lockAuthority(env).readUnlockTerms()
        if (terms?.status && terms.status !== 200) return answer(terms)
        const manifest = await syncPolicyProjection(
            env.AUTHORITY,
            now,
            sessionMode(env),
        )
        const projection = await readOpenTargetsProjection(
            env.AUTHORITY,
            now,
            sessionMode(env),
        )
        const expiresAt =
            projection.fullOpenUntil ??
            (projection.targets.length
                ? Math.max(
                      ...projection.targets.map(
                          (target: any) => target.expiresAt,
                      ),
                  )
                : null)
        return {
            locked: !isFullOpen(manifest.open),
            relockAt: expiresAt,
            remainingMs:
                expiresAt === null ? null : Math.max(0, expiresAt - now),
            rate: terms.rate,
            fullOpenUntil: projection.fullOpenUntil,
            targets: projection.targets,
            asOf: now,
        }
    })
