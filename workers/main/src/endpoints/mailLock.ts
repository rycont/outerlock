import * as v from 'valibot'
import { base } from '../auth.ts'
import { manifestResponse } from '../lock-view.js'
import { runMailLock } from '../mail-lock.js'
import { completeManifestWrite } from '../relay.js'
import { lockAuthority } from '../lock-state.js'
import { recordLastSet } from '../lock-actions.js'
import { triggerNextdnsSync } from '../sync-trigger.js'

/** The verified mail command that closes a fully open lock. Called from email(). */
export const mailLock = base
    .output(v.boolean())
    .handler(async ({ context }) => {
        const { env, ctx } = context
        const stored = await manifestResponse(env)
        return runMailLock({
            stored,
            commit: (manifest: any) =>
                completeManifestWrite(env, lockAuthority(env), manifest, {
                    record: (result: any) =>
                        ctx.waitUntil(recordLastSet(env, result)),
                    trigger: () =>
                        triggerNextdnsSync(env, (promise: Promise<any>) =>
                            ctx.waitUntil(promise),
                        ),
                }),
        })
    })
