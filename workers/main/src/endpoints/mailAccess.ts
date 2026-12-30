import * as v from 'valibot'
import { base } from '../auth.ts'
import { lockAuthority } from '../lock-state.js'

/** The verified mail command that opens the lock. Called from email(). */
export const mailAccess = base
    .input(v.unknown())
    .output(v.looseObject({ result: v.string() }))
    .handler(async ({ input, context }) =>
        lockAuthority(context.env).openFromMail(input),
    )
