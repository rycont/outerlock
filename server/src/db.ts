import { drizzle } from 'drizzle-orm/d1'
import * as schema from './schema.ts'

export const db = (env: Env) => drizzle(env.AUTHORITY, { schema })

export interface Env {
    AUTHORITY: D1Database
    LOCK: KVNamespace
    RELEASES: R2Bucket
    INBOX: KVNamespace
    ALLOWED_FROM: string
    MAIL_COMMAND_TO: string
    PASSKEY_ORIGIN: string
    ENROL_SECRET?: string
    NEXTDNS_API_KEY?: string
    NEXTDNS_API_BASE?: string
    NEXTDNS_DRYRUN?: string
    FCM_SERVICE_ACCOUNT?: string
    EMAIL?: SendEmail
}
