import * as v from 'valibot'
import { base } from '../auth.ts'
import { lockAuthority } from '../lock-state.js'

/** The verified mail command that sets the social mode. Called from email(). */
export const mailSocialMode = base
    .input(v.unknown())
    .output(v.looseObject({ result: v.string() }))
    .handler(async ({ input, context }) =>
        lockAuthority(context.env).setSocialModeFromMail(input),
    )
