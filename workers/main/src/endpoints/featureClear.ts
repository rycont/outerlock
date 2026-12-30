import * as v from 'valibot'
import { answer, base, owner, refuse } from '../auth.ts'
import { lockAuthority } from '../lock-state.js'
import { knownFeature } from '../../d1-authority/feature-state.mjs'

/** DELETE /feature-state?name=: switch one feature off. */
export const featureClear = base
    .route({
        method: 'DELETE',
        path: '/feature-state',
        operationId: 'featureClear',
    })
    .use(owner)
    .input(v.object({ name: v.string() }))
    .output(v.object({ name: v.string(), enabled: v.boolean() }))
    .handler(async ({ input, context }) => {
        if (!knownFeature(input.name)) refuse('NOT_FOUND', 'unknown_feature')
        return answer(
            await lockAuthority(context.env).setOwnerFeature({
                name: input.name,
                enabled: false,
            }),
        )
    })
