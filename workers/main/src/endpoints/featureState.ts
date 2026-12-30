import * as v from 'valibot'
import { base, owner, refuse } from '../auth.ts'
import { knownFeature, readFeature, SOCIAL_MODE } from '../../d1-authority/feature-state.mjs'

/** GET /feature-state: every feature switch there is. */
export const featureState = base
    .route({
        method: 'GET',
        path: '/feature-state',
        operationId: 'featureState',
    })
    .use(owner)
    .output(
        v.object({
            features: v.array(
                v.object({
                    name: v.string(),
                    enabled: v.boolean(),
                    updatedAt: v.nullable(v.string()),
                    updatedBy: v.string(),
                }),
            ),
        }),
    )
    .handler(async ({ context }) => {
        const { env } = context
        if (!env.AUTHORITY)
            refuse('SERVICE_UNAVAILABLE', 'unavailable')
        const row = await readFeature(env.AUTHORITY, SOCIAL_MODE)
        return {
            features: [
                row
                    ? {
                          name: row.name,
                          enabled: row.enabled,
                          updatedAt: row.updatedAt,
                          updatedBy: row.updatedBy,
                      }
                    : {
                          name: SOCIAL_MODE,
                          enabled: false,
                          updatedAt: null,
                          updatedBy: 'default',
                      },
            ],
        }
    })
