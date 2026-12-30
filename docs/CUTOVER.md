# Cutover

The new server replaces the old workers in one step. The order below keeps the
lock working the whole way and leaves every old row readable.

## 1. Before anything

- Dump the live D1 database and keep the dump. The wrangler token on the NAS
  cannot read D1; the `cf` CLI login can (`cf d1 query <id>` / `raw`), so read
  it from there and rebuild a local copy for the dry run.
- Have these values ready: the D1 id, the KV ids (state and inbox), the R2
  bucket, the NextDNS API key, the FCM service account JSON, the mailbox that
  may command the lock, and the address the lock listens on.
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
`server/migrations/0000_schema.sql` is generated from it with `drizzle-kit
generate`, never written by hand. The cutover itself is data only, in two steps
around that generated schema:

1. `server/migrations/cutover/1-rename.sql` renames every old table to
   `legacy_*`, which frees the real names.
2. Apply the generated schema (`0000_schema.sql`, or `drizzle-kit migrate`).
3. `server/migrations/cutover/2-copy.sql` copies the old rows into the new
   tables.

Nothing is dropped; reversing means renaming back.

Check afterwards: `entities` holds every lock target with its kind, `sessions`
holds the one live session, `ledger` has the same balance as before, and
`feature_state` still says whether social mode is on.

## 4. Deploy

Deploy the new server from the NAS: `cd server && npm ci && npm run deploy`.
The Relay Durable Object class is declared through `exports` in the config;
dropping the declaration is what removes it. Confirm it in the deploy output
(`exports reconciliation`) — the class must be gone when the run ends. Its
storage held the old passkeys and sessions; he agreed to re-enrol instead of
copying them.

Workers Builds still points at the deleted `workers/main`, which is why no push
deploys anything right now. That trigger is dashboard-only for us: one step for
him, with root directory `server`, build command `npm ci`, deploy command
`npm run deploy`, and `CLOUDFLARE_API_TOKEN` plus
`CLOUDFLARE_ACCOUNT_ID=151c47aea09345bea53fef9648b8b958` in the environment.

The release manifest moved to R2, so the publish script changes with it. The
one that publishes today is `/root/outerlock/rel59-b.sh` on the NAS: it uploads
the artifact to `outerlock-releases` and then writes the manifest into KV. It
now also uploads the same manifest as `latest.json` to the same bucket, and its
`url` fields already point at `/releases/<platform>/<file>`, which is what the
artifact route serves. The KV write stays until the cutover, because the old
worker still reads it; delete that line once the new server is live.

Before the real deploy, run `cf deploy --dry-run` and read the output. It must
not contain an `Autoconfig` line: when it does, the CLI ignored
`cloudflare.config.template.ts` and guessed the settings itself, and the deploy
would land without the D1 and KV bindings. The real config is generated at
deploy time from the template with the live values filled in (D1
`51b37738-ec32-41b8-b0ed-8bc2365e0ca3`, `LOCK`
`846fdfd3e8c0443d94d25ee181a062ed`, `INBOX`
`1c86a0bebce34550a618229fb538b71c`, R2 `outerlock-releases`,
`ALLOWED_FROM=rico_@mail.instinct.com`,
`MAIL_COMMAND_TO=outerlock@outerlock.postica.app`); the secrets come from the
deployment environment and never enter the repository.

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
