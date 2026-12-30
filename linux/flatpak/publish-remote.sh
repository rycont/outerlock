#!/usr/bin/env bash
# Run only from the main-only release environment, after the official artifact audit.
set -euo pipefail
umask 077
export LC_ALL=C AWS_REQUEST_CHECKSUM_CALCULATION=when_required AWS_RESPONSE_CHECKSUM_VALIDATION=when_required
bundle=${1:?official bundle}
bundle_sha256=${2:?official SHA-256}
unsigned_commit=${3:?official OSTree checksum}
[[ "${GITHUB_SHA:?}" =~ ^[0-9a-f]{40}$ && "$bundle_sha256" =~ ^[0-9a-f]{64}$ ]]
[[ "${OUTERLOCK_R2_ACCOUNT_ID:?}" =~ ^[0-9a-f]{32}$ && "${OUTERLOCK_FLATPAK_FINGERPRINT:?}" =~ ^[0-9A-F]{40}$ ]]
test "$GITHUB_REF" = refs/heads/main
printf '%s  %s\n' "$bundle_sha256" "$bundle" | sha256sum --check --strict
root=$(mktemp -d)
export GNUPGHOME="$root/keyring"
trap 'gpgconf --kill all || true; rm -rf -- "$root"' EXIT
install -m700 -d "$GNUPGHOME"
printf '%s' "${OUTERLOCK_FLATPAK_SIGNING_KEY:?missing signing key}" | base64 --decode | gpg --batch --import
unset OUTERLOCK_FLATPAK_SIGNING_KEY
fingerprint="$OUTERLOCK_FLATPAK_FINGERPRINT"
gpg --batch --with-colons --list-secret-keys "$fingerprint" | awk -F: '$1=="fpr"{print $10}' | grep -Fx "$fingerprint"
gpg --batch --export "$fingerprint" > "$root/release.gpg"
test -s "$root/release.gpg"
ref=app/dev.rycont.Outerlock/x86_64/master
endpoint="https://$OUTERLOCK_R2_ACCOUNT_ID.r2.cloudflarestorage.com"
bucket=outerlock-flatpak
site=https://flatpak.postica.app
s3() { aws --endpoint-url "$endpoint" --region auto --no-cli-pager "$@"; }
repo="$root/release"
ostree --repo="$repo" init --mode=archive
# Ref and summary are trusted only after OSTree checks the configured public key.
# The dedicated bucket is empty on the first release; a partially initialized repo fails closed.
status=$(curl --silent --show-error --max-time 20 -o /dev/null -w '%{http_code}' "$site/repo/summary")
case "$status" in
  200)
    curl -fSs --max-time 20 "$site/repo/summary" -o "$root/previous-summary"
    curl -fSs --max-time 20 "$site/repo/summary.sig" -o "$root/previous-summary.sig"
    ostree --repo="$repo" remote add --gpg-import="$root/release.gpg" --set=gpg-verify-summary=true seed "$site/repo/"
    ostree --repo="$repo" pull --mirror seed "$ref" appstream/x86_64 appstream2/x86_64
    ostree --repo="$repo" remote delete seed
    ;;
  404)
    count=$(s3 s3api list-objects-v2 --bucket "$bucket" --prefix repo/ --max-items 1 --query 'length(Contents || `[]`)' --output text)
    test "$count" = 0 || { echo 'Partial or unreachable release, refusing to reset history.' >&2; exit 1; }
    ;;
  *) echo "Unable to verify live repository summary ($status)." >&2; exit 1;;
esac
bash "$(dirname "$0")/prepare-remote.sh" "$bundle" "$repo" "$GITHUB_SHA" "$unsigned_commit" "$fingerprint"
# An unrelated commit is harmless; a newer release-relevant head must publish itself.
require_current_release() {
  local head
  head=$(gh api "repos/$GITHUB_REPOSITORY/branches/main" --jq .commit.sha)
  [[ "$head" =~ ^[0-9a-f]{40}$ ]]
  [[ "$head" != "$GITHUB_SHA" ]] || return 0
  gh api "repos/$GITHUB_REPOSITORY/compare/$GITHUB_SHA...$head" > "$root/compare.json"
  python3 - "$root/compare.json" <<'PY'
import json,sys
x=json.load(open(sys.argv[1])); fs=x.get('files')
if x.get('status') not in ('ahead','identical') or not isinstance(fs,list) or len(fs)>=300:
    raise SystemExit('Cannot verify release is current')
for f in fs:
    for name in (f.get('filename',''), f.get('previous_filename','')):
        if name.startswith(('app/','linux/flatpak/','linux/host-hook/')) or name=='.github/workflows/flatpak.yml':
            raise SystemExit('A newer release-relevant main commit superseded this build')
PY
}
require_current_release
# Objects and deltas are content-addressed. Keep history and do not use --delete.
s3 s3 sync "$repo/objects/" "s3://$bucket/repo/objects/" --size-only --no-progress --only-show-errors --cache-control 'public,max-age=31536000,immutable'
s3 s3 sync "$repo/deltas/" "s3://$bucket/repo/deltas/" --size-only --no-progress --only-show-errors --cache-control 'public,max-age=31536000,immutable'
# The canonical index signature and compressed per-architecture summaries must
# exist before the small mutable index advertises them.
s3 s3 sync "$repo/summaries/" "s3://$bucket/repo/summaries/" --size-only --no-progress --only-show-errors --cache-control 'public,max-age=31536000,immutable'
index_digest=$(sha256sum "$repo/summary.idx" | cut -d' ' -f1)
curl -fSs --retry 3 --max-time 30 "$site/repo/summaries/$index_digest.idx.sig" -o "$root/observed-index-signature"
cmp "$repo/summaries/$index_digest.idx.sig" "$root/observed-index-signature"
require_current_release
mutable() { s3 s3 cp "$1" "s3://$bucket/$2" --no-progress --only-show-errors --cache-control 'no-store,max-age=0' --content-type "${3:-application/octet-stream}"; }
printf '[Flatpak Ref]\nTitle=Outerlock\nName=dev.rycont.Outerlock\nBranch=master\nUrl=%s/repo/\nIsRuntime=false\nRuntimeRepo=https://dl.flathub.org/repo/flathub.flatpakrepo\nSuggestRemoteName=outerlock\nGPGKey=%s\n' "$site" "$(base64 -w0 "$root/release.gpg")" > "$root/outerlock.flatpakref"
if [[ -f "$root/previous-summary" ]]; then
  curl -fSs --max-time 20 "$site/repo/summary" -o "$root/before-commit"
  cmp "$root/previous-summary" "$root/before-commit"
  curl -fSs --max-time 20 "$site/repo/summary.sig" -o "$root/before-commit"
  cmp "$root/previous-summary.sig" "$root/before-commit"
fi
mutable "$repo/config" repo/config text/plain
# OSTree's summary and detached signature are separate objects. During these
# writes clients may fail closed and retry. If the write outcome is uncertain,
# compare public state before restoring the prior signed pair.
put_pair() {
  mutable "$repo/summary.sig" repo/summary.sig && mutable "$repo/summary" repo/summary
}
verify_pair() {
  curl -fSs --max-time 20 "$site/repo/summary.sig" -o "$root/pair-check" && cmp "$repo/summary.sig" "$root/pair-check" &&
    curl -fSs --max-time 20 "$site/repo/summary" -o "$root/pair-check" && cmp "$repo/summary" "$root/pair-check"
}
if ! put_pair && ! verify_pair; then
  if [[ -f "$root/previous-summary" ]]; then
    mutable "$root/previous-summary.sig" repo/summary.sig
    mutable "$root/previous-summary" repo/summary
    echo 'Publishing failed; restored the previous signed summary pair.' >&2
  fi
  exit 1
fi
s3 s3 cp "$repo/refs/heads/" "s3://$bucket/repo/refs/heads/" --recursive --no-progress --only-show-errors --cache-control 'no-store,max-age=0' --content-type text/plain
# The alias serves older index readers. Modern readers use the already-published
# content-addressed signature and therefore do not depend on these writes being simultaneous.
mutable "$repo/summary.idx.sig" repo/summary.idx.sig
mutable "$repo/summary.idx" repo/summary.idx
mutable "$root/outerlock.flatpakref" outerlock.flatpakref application/vnd.flatpak.ref
# Verify the public origin, rather than only checking S3's writer response.
for item in repo/summary repo/summary.sig repo/summary.idx repo/summary.idx.sig outerlock.flatpakref; do
  curl -fSs --retry 3 --max-time 30 "$site/$item" -o "$root/observed"
  case "$item" in repo/*) cmp "$root/observed" "$repo/${item##*/}";; *) cmp "$root/observed" "$root/$item";; esac
done
printf 'Signed remote: %s/outerlock.flatpakref\nSigned app commit: %s\n' "$site" "$(ostree --repo="$repo" rev-parse "$ref")" >> "$GITHUB_STEP_SUMMARY"
