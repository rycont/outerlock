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
  `ci/worker-build` against it.

## 2. Bindings

The new server reads: `AUTHORITY` (D1), `RELEASES` (R2), `ALLOWED_FROM`,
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

Run these three steps once, from the NAS, before the first deploy, with the same
commands the deploy uses so `d1_migrations` stays the one record of what has been
applied:

```sh
cf d1 migrations apply "$OUTERLOCK_D1_ID" --dir server/migrations/cutover --pattern 'server/migrations/cutover/1-*.sql'
cf d1 migrations apply "$OUTERLOCK_D1_ID" --dir server/migrations
cf d1 migrations apply "$OUTERLOCK_D1_ID" --dir server/migrations/cutover --pattern 'server/migrations/cutover/2-*.sql'
```

Never by hand and never with `drizzle-kit migrate`: the deploy's apply would
retry an unrecorded migration and fail. The deploy below repeats these behind a
guard that finds them done and skips; delete that branch of
`server/scripts/deploy.sh` once the cutover has succeeded.

Check afterwards: `entities` holds every lock target with its kind, `sessions`
holds the one live session, `ledger` has the same balance as before, and
`feature_state` still says whether social mode is on.

## 4. Deploy

`npm run deploy` (from `server/`) is the whole deploy, run by Workers Builds
from now on:

1. Writes `cloudflare.config.ts` from the environment with
   `ci/worker-production-config.py`, so the D1 id the migrations run against is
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

The first deploy runs through Workers Builds so it exercises the same path every
later deploy uses. There is no manual `cf deploy` from the NAS.

Order:

1. Finish every push to `main`. Nothing may be pushed after the trigger exists
   until the migration is done.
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

   The build token comes from `cf builds tokens list` (one exists:
   `609af242-81d1-41ae-b4d3-e7073dd448bb`); `cf builds tokens create` mints a
   fresh one if it should be per-project. No dashboard step is needed for it.

   `npm run deploy` runs the migrations too, and the build token Workers Builds
   mints for itself carries no D1 scope. So the trigger also needs
   `CLOUDFLARE_API_TOKEN` with Workers Scripts Write and D1 Write, made with:

       cf accounts tokens create --name outerlock-deploy \
         --policies '[{"effect":"allow",
           "permission_groups":[{"id":"e086da7e2179491d91ee5f35b3ca210a"},
                                {"id":"09b2857d1c31407795e75e3fed8617a1"}],
           "resources":{"com.cloudflare.api.account.151c47aea09345bea53fef9648b8b958":"*"}}]'

   (`e086da7e…` is Workers Scripts Write, `09b2857d…` is D1 Write.) Put the
   returned value into the build configuration's environment as
   `CLOUDFLARE_API_TOKEN`, together with
   `CLOUDFLARE_ACCOUNT_ID=151c47aea09345bea53fef9648b8b958`, and set
   `NEXTDNS_API_KEY`, `FCM_SERVICE_ACCOUNT`, `PASSKEY_ORIGIN` and
   `ENROL_SECRET` the same way. `NEXTDNS_DRYRUN` starts at `1`: the first sync
   after the cutover is when the live block list changes shape, so it is read
   before it applies. Mint a fresh build token for this project with
   `cf builds tokens create` rather than reusing another project's.

**Push freeze.** Between step 2 and step 5 nobody pushes to `main` except the
agent running this runbook. Any push in that window deploys the new server onto
a database that has not been migrated yet.
3. Run the D1 migration (section 3) with the `cf` CLI login from the NAS
   (`cf d1 query`); its OAuth scopes include `d1: write` and
   `workers-scripts: write`, so no separate token is needed. `cf accounts tokens`
   can mint a scoped API token instead if one is wanted. The old worker loses
   its tables here, so the lock is fail-closed for the seconds it takes.
4. Fire the build: `cf builds create outerlock`, or retry the head commit.
5. Verify `/locked`, `/feature-state` and `/releases/manifest` on the new
   worker, then push the client commits.
6. Read the first NextDNS sync log. It must show the intended catalog: the dns
   entities, including the five domains that are blocked at both layers
   (`arxiv.org`, `hf.co`, `huggingface.co`, `huggingface.com`,
   `wikipedia.org`), and the pluck lines as network entities, with
   `google.com/search` style entries staying URL-scoped. When it matches, set
   `NEXTDNS_DRYRUN=0`, redeploy through the same build path, and confirm the
   real sync applies that diff. This is the last cutover step.

The Relay Durable Object class is declared through `exports` in the config;
dropping the declaration is what removes it. Confirm it in the build output
(`exports reconciliation`) — the class must be gone when the run ends. Its
storage held the old passkeys and sessions; he agreed to re-enrol instead of
copying them.

Before the first real build, run `cf deploy --dry-run` from `server/` with the
generated config and read the output. It must not contain an `Autoconfig` line:
when it does, the CLI ignored `cloudflare.config.template.ts` and guessed the
settings itself, and the build would deploy without the D1 and R2 bindings. The
config is generated at build time by `ci/worker-production-config.py` from the
template with the live values filled in (D1
`51b37738-ec32-41b8-b0ed-8bc2365e0ca3`, R2 `outerlock-releases`,
`ALLOWED_FROM=rico_@mail.instinct.com`,
`MAIL_COMMAND_TO=outerlock@outerlock.postica.app`); secrets come from the
deployment environment and never enter the repository.

The release manifest moved to R2, so the publish script changes with it. The
one that publishes today is `/root/outerlock/rel59-b.sh` on the NAS: it uploads
the artifact to `outerlock-releases` and then writes the manifest into KV. It
now also uploads the same manifest as `latest.json` to the same bucket, and its
`url` fields already point at `/releases/<platform>/<file>`, which is what the
artifact route serves. The KV write stays until the cutover, because the old
worker still reads it; delete that line once the new server is live.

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

## 7b. The first unlock after the cutover

The migrated database starts with social mode off, so `POST /unlock` answers
`409 social_mode_off` until the feature is enabled. That is expected: enable it
with `featureSet` (mail or HTTP), then retry the unlock. Closing the lock is
never gated.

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
