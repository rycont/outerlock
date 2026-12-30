import * as v from 'valibot'
import { answer, base, owner, refuse } from '../auth.ts'
import { lockAuthority } from '../lock-state.js'
import { knownFeature } from '../../d1-authority/feature-state.mjs'

/** PUT /feature-state {name, enabled}: set one switch. */
export const featureToggle = base
    .route({
        method: 'PUT',
        path: '/feature-state',
        operationId: 'featureToggle',
    })
    .use(owner)
    .input(v.strictObject({ name: v.string(), enabled: v.boolean() }))
    .output(v.object({ name: v.string(), enabled: v.boolean() }))
    .handler(async ({ input, context }) => {
        if (!knownFeature(input.name)) refuse('NOT_FOUND', 'unknown_feature')
        return answer(
            await lockAuthority(context.env).setOwnerFeature({
                name: input.name,
                enabled: input.enabled,
            }),
        )
    })
