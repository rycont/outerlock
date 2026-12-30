import * as v from 'valibot'
import { base, refuse } from '../auth.ts'
import { sessionMode } from '../../d1-authority/current-shadow.mjs'
import { readLockedProjection } from '../../d1-authority/locked-projection.mjs'

export const locked = base
    .route({ method: 'GET', path: '/locked', operationId: 'locked' })
    .output(
        v.array(
            v.object({
                id: v.string(),
                kind: v.string(),
                groups: v.array(v.string()),
            }),
        ),
    )
    .handler(async ({ context }) => {
        if (!context.env.AUTHORITY)
            throw refuse('NOT_FOUND', 'not_found')
        try {
            return await readLockedProjection(
                context.env.AUTHORITY,
                Date.now(),
                sessionMode(context.env),
            )
        } catch {
            throw refuse('SERVICE_UNAVAILABLE', 'state unavailable')
        }
    })
