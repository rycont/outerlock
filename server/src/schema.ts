// The whole store. One row per thing the server decides, no legacy columns.
import {
    integer,
    primaryKey,
    sqliteTable,
    text,
    real,
} from 'drizzle-orm/sqlite-core'

/** What the lock can open: a package, a domain, a command, a site. */
export const entities = sqliteTable('entities', {
    name: text('name').primaryKey(),
    /** android | dns | cli | network */
    kind: text('kind').notNull(),
    /** Group labels on this entry. Empty until someone fills them. */
    groups: text('groups', { mode: 'json' }).$type<string[]>().notNull(),
})

/** One open window. Empty targets with wildcard 0 means nothing is open. */
export const sessions = sqliteTable('sessions', {
    id: text('id').primaryKey(),
    startsAt: integer('starts_at').notNull(),
    endsAt: integer('ends_at').notNull(),
    closedAt: integer('closed_at'),
    // The multiple of the seconds a window costs. 1 is an ordinary unlock.
    rate: real('rate').notNull(),
    wildcard: integer('wildcard').notNull(),
})

export const sessionTargets = sqliteTable(
    'session_targets',
    {
        sessionId: text('session_id').notNull(),
        entityName: text('entity_name').notNull(),
    },
    (table) => [primaryKey({ columns: [table.sessionId, table.entityName] })],
)

export const ledger = sqliteTable('ledger', {
    id: text('id').primaryKey(),
    at: integer('at').notNull(),
    deltaSeconds: integer('delta_seconds').notNull(),
    kind: text('kind').notNull(),
    reason: text('reason').notNull(),
    // A caller-supplied id that makes the entry idempotent: a delivery retried
    // with the same operation writes one row, not two. Old rows keep NULL, and
    // SQLite lets any number of NULLs share a unique index.
    operation: text('operation').unique(),
})

export const devices = sqliteTable('devices', {
    id: text('id').primaryKey(),
    platform: text('platform').notNull(),
    token: text('token').notNull(),
    // The device's own bearer token: reading what to enforce is not public.
    secret: text('secret'),
    updatedAt: integer('updated_at').notNull(),
})

export const featureState = sqliteTable('feature_state', {
    name: text('name').primaryKey(),
    enabled: integer('enabled').notNull(),
    updatedAt: integer('updated_at').notNull(),
})

/**
 * What he ate or drank. The assistant writes a row when he says it, and the
 * phone reads the rows it has not written to Health Connect yet. Nothing here
 * is derived: one row is one thing he reported.
 */
export const healthRecords = sqliteTable('health_records', {
    /** Supplied by the caller so a retried write lands once. */
    id: text('id').primaryKey(),
    /** nutrition | alcohol */
    kind: text('kind').notNull(),
    /** When it started, epoch ms. */
    at: integer('at').notNull(),
    /** When it ended, epoch ms. Nutrition is an interval; alcohol is a point. */
    until: integer('until'),
    /** The dish or the drink, in his words. */
    label: text('label').notNull(),
    /** Nutrition only: breakfast | lunch | dinner | snack. */
    meal: text('meal'),
    kcal: real('kcal'),
    sugarGrams: real('sugar_grams'),
    /** Alcohol only: which drink it was, as Health Connect names it. */
    beverage: text('beverage'),
    /** Alcohol only. */
    alcoholGrams: real('alcohol_grams'),
    drinks: real('drinks'),
    note: text('note'),
    createdAt: integer('created_at').notNull(),
})

/** Passkeys live here, copied once from the old Relay storage. */
export const passkeyCredentials = sqliteTable('passkey_credentials', {
    id: text('id').primaryKey(),
    publicKey: text('public_key').notNull(),
    counter: integer('counter').notNull(),
    createdAt: integer('created_at').notNull(),
    // What the authenticator said it can do. A password manager only offers a
    // stored passkey when the request names a transport it can serve.
    transports: text('transports'),
})

/** A challenge lives until the response that answers it arrives. */
export const passkeyChallenges = sqliteTable('passkey_challenges', {
    challenge: text('challenge').primaryKey(),
    kind: text('kind').notNull(),
    expiresAt: integer('expires_at').notNull(),
})

/** One-time token that lets an owner session enrol another authenticator. */
export const passkeyEnrolments = sqliteTable('passkey_enrolments', {
    token: text('token').primaryKey(),
    expiresAt: integer('expires_at').notNull(),
})

/**
 * OAuth 2.1 for /mcp: a client registers itself, the owner approves it with a
 * passkey, and the client gets a bearer token that carries the owner's rights.
 */
export const oauthClients = sqliteTable('oauth_clients', {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    redirectUris: text('redirect_uris', { mode: 'json' })
        .$type<string[]>()
        .notNull(),
    createdAt: integer('created_at').notNull(),
})

export const oauthConsents = sqliteTable('oauth_consents', {
    hash: text('hash').primaryKey(),
    clientId: text('client_id').notNull(),
    redirectUri: text('redirect_uri').notNull(),
    challenge: text('challenge').notNull(),
    scope: text('scope').notNull(),
    state: text('state').notNull(),
    expiresAt: integer('expires_at').notNull(),
})

export const oauthCodes = sqliteTable('oauth_codes', {
    hash: text('hash').primaryKey(),
    clientId: text('client_id').notNull(),
    redirectUri: text('redirect_uri').notNull(),
    challenge: text('challenge').notNull(),
    scope: text('scope').notNull(),
    expiresAt: integer('expires_at').notNull(),
})

export const oauthTokens = sqliteTable('oauth_tokens', {
    hash: text('hash').primaryKey(),
    clientId: text('client_id').notNull(),
    kind: text('kind').notNull(),
    scope: text('scope').notNull(),
    expiresAt: integer('expires_at').notNull(),
})

export const passkeySessions = sqliteTable('passkey_sessions', {
    token: text('token').primaryKey(),
    expiresAt: integer('expires_at').notNull(),
})
