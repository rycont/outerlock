# Cutover

The new server replaces the old workers in one step. The order below keeps the
lock working the whole way and leaves every old row readable.

## 1. Before anything

- Dump the live D1 database and keep the dump.
- Have these values ready: the D1 id, the KV ids (state and inbox), the R2
  bucket, the NextDNS API key, the FCM service account JSON, the mailbox that
  may command the lock, and the address the lock listens on.
- Point a preview at the new server with the dump loaded and run the checks in
  `ci/worker-build` against it.

## 2. Bindings

The new server reads: `AUTHORITY` (D1), `LOCK` (KV), `INBOX` (KV), `RELEASES`
(R2), `EMAIL` (send_email), `ALLOWED_FROM`, `MAIL_COMMAND_TO`, `NEXTDNS_API_KEY`,
`FCM_SERVICE_ACCOUNT`, `PASSKEY_ORIGIN`, `ENROL_SECRET`. Nothing else.

## 3. Migration

Run `server/migrations/0001-cutover.sql` once, against the live database, with
the dump in hand. It renames every old table to `legacy_*` and copies into the
new shape. Nothing is dropped; reversing means renaming back.

Check afterwards: `entities` holds every lock target with its kind, `sessions`
holds the one live session, `ledger` has the same balance as before, and
`feature_state` still says whether social mode is on.

## 4. Deploy

Deploy the new server, then delete the Relay Durable Object class in the same
wrangler migration (`deleted_classes`). Its storage held the old passkeys and
sessions; he agreed to re-enrol instead of copying them.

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

## 8. Afterwards

- `GET /releases/manifest` answers with the same shape as before.
- The NextDNS profile is reconciled on the first state change: every entity of
  kind dns is active exactly while the open session does not cover it.
- `/push/status` is gone; FCM is the only push path.
