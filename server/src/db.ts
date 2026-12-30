import { drizzle } from 'drizzle-orm/d1'
import * as schema from './schema.ts'

export const db = (env: Env) => drizzle(env.DB, { schema })

export interface Env {
    DB: D1Database
    RELEASES: R2Bucket
    ALLOWED_FROM: string
    MAIL_COMMAND_TO: string
    PASSKEY_ORIGIN: string
    ENROL_SECRET?: string
    NEXTDNS_API_KEY?: string
    NEXTDNS_API_BASE?: string
    NEXTDNS_DRYRUN?: string
    FCM_SERVICE_ACCOUNT?: string
    /** Unix ms until which an unauthenticated GET /locked is still answered. */
    LOCKED_GRACE_UNTIL?: string
}
