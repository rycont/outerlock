# Cutover

The new server replaces the old workers in one step. The order below keeps the
lock working the whole way and leaves every old row readable.

## 1. Before anything

- Dump the live D1 database and keep the dump. The wrangler token on the NAS
  cannot read D1; the `cf` CLI login can (`cf d1 query <id>` / `raw`), so read
  it from there and rebuild a local copy for the dry run.
- Have these values ready: the D1 id, the R2 bucket, the NextDNS API key,
  the FCM service account JSON, the mailbox that may command the lock, and the
  address the lock listens on.
- Point a preview at the new server with the dump loaded and run the checks in
  `tooling/worker-build` against it.

## 2. Bindings

The new server reads: `DB` (D1), `RELEASES` (R2), `ALLOWED_FROM`,
`MAIL_COMMAND_TO`, `NEXTDNS_API_KEY`, `NEXTDNS_DRYRUN`, `FCM_SERVICE_ACCOUNT`,
`PASSKEY_ORIGIN`, `ENROL_SECRET`. There is no KV binding at all: the release
manifest is `latest.json` in the R2 bucket, next to the artifacts.

Both old KV namespaces (the state one and the mail inbox) are dead weight after
the cutover and go on the post-deploy deletion list in §9.

## 3. Migration

The table definitions live in `server/src/schema.ts`; the SQL in
`server/migrations/0000_schema.sql` is generated from it with `npm run
migrations` (`drizzle-kit generate`), never written by hand. `npm run check`
regenerates into a scratch copy of `migrations/` and fails on any difference, so
a schema edit cannot land without its migration. (`drizzle-kit check` does not
cover this: it validates the chain it already has and never compares that SQL
against the schema.)

The cutover itself is data only, in two steps around that generated schema:

1. `server/migrations/cutover/1-rename.sql` renames every old table to
   `legacy_*`, which frees the real names.
2. The generated schema creates the new tables.
3. `server/migrations/cutover/2-copy.sql` copies the old rows into the new
   tables.

Nothing is dropped; reversing means renaming back.

These three steps are not run by hand. The first build runs `npm run deploy`,
and `server/scripts/deploy.sh` runs them from its guarded cutover branch:
`1-rename`, then `cf d1 migrations apply` over `migrations/`, then `2-copy`,
then `cf deploy`, all inside one CI run. The old worker loses its tables at
`1-rename` and is replaced at `cf deploy`, so the fail-closed window is the span
between those two points in that one run, and nothing outside it can widen it.

The guard asks the database whether the old shape is still in place (`entities`
present, `legacy_entities` absent) rather than whether `legacy_*` tables exist,
because those are kept forever and `2-copy` is a plain `INSERT`: a looser guard
would copy the ledger a second time. It was checked against a local D1 seeded
with the old shape, including the second-pass no-op.

Because the same `cf d1 migrations apply` records each step in `d1_migrations`,
never apply these by hand and never with `drizzle-kit migrate`; an unrecorded
migration makes the deploy's apply retry it and fail. Delete the cutover branch
of `server/scripts/deploy.sh` once the cutover has succeeded.

Check afterwards: `entities` holds every lock target with its kind, `sessions`
holds the one live session, `ledger` has the same balance as before, and
`feature_state` still holds the switches the app reads.

## 4. Deploy

**A build does not deploy.** Workers Builds is configured with `npm run deploy`
as its deploy command, so it runs this script for every push to `main`. The
script refuses inside a build and exits without changing anything: on 2027-01-01
two pushes migrated the production database by themselves (0008 at 17:09:50,
0009 at 17:31:01) while the worker stayed on its old version, which left the
database ahead of the code. `OUTERLOCK_DEPLOY_FROM_BUILD=1` overrides the
refusal for the rare build that really is the place to deploy.

`npm run deploy` (from `server/`) is the whole deploy, run on purpose from a
shell that holds `CLOUDFLARE_API_TOKEN` and `OUTERLOCK_D1_ID`:

1. Writes `cloudflare.config.ts` from the environment with
   `tooling/worker-production-config.py`, so the D1 id the migrations run against is
   the one the worker is bound to. It removes the file again on exit.
2. Asks the database whether the cutover is still pending (the old `entities`
   table present, no `legacy_entities` yet). If it is, it applies
   `cutover/1-rename.sql`, the generated schema and `cutover/2-copy.sql` in that
   order. After the NAS has run the cutover (section 3) this finds nothing and
   applies nothing. The guard checks the old shape rather than the presence of
   `legacy_*` tables, because those are kept forever and `2-copy` is a plain
   `INSERT`, so a looser guard would copy the ledger twice.
3. Applies any pending migration from `migrations/`.
4. `cf deploy`.

The deploy deletes the old worker's Relay Durable Object class: the template
declares it in `exports` as `{ state: 'deleted' }` and leaves no binding, so the
class, its namespace and its storage go in this deploy. That is what the live
worker needs (10064 without the declaration, 10061 if the binding outlived the
class). Its storage held the old passkeys and sessions; he agreed to re-enrol
instead of copying them.

The first deploy runs through Workers Builds so it exercises the same path every
later deploy uses. There is no manual `cf deploy` from the NAS.

Order:

1. Finish every push to `main`.
2. Create the build configuration once, from the NAS:

       cf builds workers create outerlock \
         --git-repository-provider-type github \
         --git-repository-repo-id <repo id: gh api repos/rycont/outerlock --jq .id> \
         --git-repository-repo-name outerlock \
         --git-repository-provider-account-name rycont \
         --git-repository-branch main \
         --previews-base-config-root-directory server \
         --previews-base-config-build-command "npm ci" \
         --previews-base-config-deploy-command "npm run deploy" \
         --previews-base-config-build-token-uuid <build token>

   Mint a fresh build token for this project with `cf builds tokens create`;
   `cf builds tokens list` shows the existing ones.

   `npm run deploy` runs the migrations, and the build token Workers Builds
   mints for itself carries no D1 scope, so the trigger also needs
   `CLOUDFLARE_API_TOKEN` with Workers Scripts Write and D1 Write:

       cf accounts tokens create --name outerlock-deploy \
         --policies '[{"effect":"allow",
           "permission_groups":[{"id":"e086da7e2179491d91ee5f35b3ca210a"},
                                {"id":"09b2857d1c31407795e75e3fed8617a1"}],
           "resources":{"com.cloudflare.api.account.<account id>":"*"}}]'

   (`e086da7e…` is Workers Scripts Write, `09b2857d…` is D1 Write.) Set it in
   the build configuration's environment together with
   `CLOUDFLARE_ACCOUNT_ID=<account id>`,
   `NEXTDNS_API_KEY`, `FCM_SERVICE_ACCOUNT`, `PASSKEY_ORIGIN` and
   `ENROL_SECRET`. The two secret values are staged on the NAS workmachine at
   `/root/outerlock/secrets/fcm-service-account.json` and
   `/root/outerlock/secrets/nextdns-api-key`; read each once when filling the
   environment and never print it. `NEXTDNS_DRYRUN` is `0` in production, or
   left unset: the cutover deploys with the real sync on, and the first sync log
   is read afterwards.
3. Fire the build: `cf builds create outerlock`. Its `npm run deploy` runs the
   guarded cutover (section 3) and then deploys.
4. Verify `/locked`, `/feature-state` and `/releases/manifest` on the new
   worker.
5. Push the client commits.
6. Read the first NextDNS sync log and compare it with the intended catalog:
   the dns entities, including the five domains blocked at both layers
   (`arxiv.org`, `hf.co`, `huggingface.co`, `huggingface.com`,
   `wikipedia.org`), and the pluck lines as network entities, with
   `google.com/search` style entries staying URL-scoped. The sync has already
   applied by the time this log exists, so a mismatch is corrected by fixing the
   entities and letting the next state change sync again.
7. Delete the old KV state (section 9).

**Push freeze.** From step 2 until step 4 nobody pushes to `main` except the
agent running this runbook. A push in that window starts a build whose deploy
step would land the new server on a database that has not been migrated yet.

## 5. Enrol

1. Set `ENROL_SECRET` on the deployment.
2. `POST /auth/passkeys/registration-tokens` with `Authorization: Bearer
   $ENROL_SECRET` → `{ "registrationToken": "..." }`.
3. Open `https://<origin>/auth/passkeys#token=<registrationToken>` on the phone
   and register. The token is single use and dies after ten minutes.
4. Sign in with the passkey, then rotate `ENROL_SECRET`.

## 6. Mail

Point the Email Routing rule at the main worker and keep `MAIL_COMMAND_TO` as
the only address that commands the lock. Send one real mail with
`{"command":"locked"}` and confirm the reply is the lock list. Then send
`{"command":"unlockSet","until":0}` and confirm the reply and the state.

## 7. Clients

The Slint client must move in the same deploy: `/locked`, `/unlock` (GET and
POST), `/feature-state`, `/balance`, `/device`. Nothing else answers.

The client cannot update itself after this: it looks for the manifest at
`/releases/version/current.json`, which the old worker served from KV and this
one does not serve at all. So the phone gets the new build over adb (lock ops
has wireless adb), then enrols.

The desktop takes the Flatpak publish from the same push and updates with
`flatpak update` on xflip — but only if xflip runs the Flatpak build. If it
still runs the Compose JAR, move it to the Flatpak first: nothing else keeps
the PC lock alive. xflip is not reachable right now, so this is a
**post-cutover step**: the machine picks up the new build the next time it is
on. It does not block the cutover.

After the first successful session the app posts its FCM token to `/device`.
Until that happens the server has no device to push to, so check `/device` rows
(or a real lock change) before trusting the push path.

## 7a. MCP clients sign in with OAuth

`/mcp` answers outside MCP clients through OAuth 2.1: they register at
`POST /register` (DCR, public client, PKCE S256), the owner approves at
`GET /authorize` with the passkey they already have (the page sends them to
`/auth/passkeys?return=...` and back), and `POST /token` returns an access token
that `/mcp` accepts exactly like a passkey session. Tokens live in
`oauth_tokens` as hashes, one hour for access and thirty days for a rotating
refresh token. The passkey session keeps working beside it.

## 7b. The first unlock after the cutover

The migrated database carries whatever switches it carried before; the server
stores them and reads none of them. The rate is one number, the multiple of the seconds a window
costs; a caller that states none gets 1. The server applies no policy to it:
any finite, non-negative number is accepted, and the close books
`floor(open seconds * rate)`, which may leave the balance negative. What 2x or
a free window means belongs to the client. `GET /unlock` reports the open
window's own rate, and 1 while nothing is open. Closing is never gated.

`targets` names entries or groups. A window covers exactly the entries it
names, plus every entry carrying a named group, and a name the catalog does not
have is `400 unknown_target`.

The switch is only storage: turning it off no longer closes an open window. The
app closes the window itself when it turns the mode off, and the assistant's
off command has to send `unlockSet` with `until: 0` after `featureSet`.

## 8. Afterwards

- `GET /releases/manifest` answers with the same shape as before.
- `/releases/{platform}/{name}` still reads the same R2 keys, so artifacts
  download exactly as before; only the manifest path changed.
- The NextDNS profile is reconciled on the first state change: every entity of
  kind dns is active exactly while the open session does not cover it.
- `/push/status` is gone; FCM is the only push path.

## 9. KV cleanup after the deploy

The old KV keys are cleanup, not a migration: nothing is copied out of them, and
the new server has no KV binding at all. Delete them only after the new server
answers `/locked` and `/releases/manifest` correctly, and only then — the old
workers read these keys for as long as they are live, so an early delete drops
the lock state and the release manifest.

There is nothing left to keep. Delete both namespaces whole:

- `LOCK` (`846fdfd3e8c0443d94d25ee181a062ed`): `locked`, `lock_rev`, `last_set`,
  `blocklist`, `targets`, `targets_nextdns`, `playgate`, `manifest`,
  `manifest:fraction`, `manifest:rates`, `nextdns:sync`, `feed`, `feed_events`,
  `releases`, and the seven `img:*` keys.
- `INBOX` (`1c86a0bebce34550a618229fb538b71c`): the four `msg/*` keys expire on
  their own within the week; the namespace goes with them.

The `SESSION` and `afkathon-2026-session` namespaces belong to other projects
and are not ours to touch.

Before deleting `releases`, confirm `latest.json` is already in the
`outerlock-releases` bucket with the artifacts; see §4 for the publish path.
