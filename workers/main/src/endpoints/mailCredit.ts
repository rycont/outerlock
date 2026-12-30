import * as v from 'valibot'
import { base } from '../auth.ts'
import { creditFromMail } from '../../d1-authority/mail-credit.mjs'

/** The verified mail command that credits time. Called from email(). */
export const mailCredit = base
    .input(v.unknown())
    .output(v.looseObject({ result: v.string() }))
    .handler(async ({ input, context }) =>
        creditFromMail(context.env.AUTHORITY, input),
    )
