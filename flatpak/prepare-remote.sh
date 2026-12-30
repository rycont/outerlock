#!/usr/bin/env bash
# Import the exact official .flatpak into a signing repo. Never deploy any files on the host.
set -euo pipefail
umask 077
input=${1:?official bundle path}
repo=${2:?archive repository path}
source_sha=${3:?official source commit}
source_commit=${4:?official unsigned OSTree checksum}
fingerprint=${5:?release signing fingerprint}
[[ "$source_sha" =~ ^[0-9a-f]{40}$ && "$source_commit" =~ ^[0-9a-f]{64}$ && "$fingerprint" =~ ^[0-9A-F]{40}$ ]]
ref=app/dev.rycont.Outerlock/x86_64/master
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
ostree --repo="$scratch/input" init --mode=archive
flatpak build-import-bundle --no-update-summary "$scratch/input" "$input"
test "$(ostree --repo="$scratch/input" rev-parse "$ref")" = "$source_commit"
metadata_path=/files/share/outerlock/host-hook/host-hook.json
ostree --repo="$scratch/input" cat "$source_commit" "$metadata_path" > "$scratch/hook.json"
python3 - "$scratch/hook.json" "$source_sha" <<'PY'
import json,sys
x=json.load(open(sys.argv[1]))
assert x['source_commit']==sys.argv[2] and x['app_id']=='dev.rycont.Outerlock'
assert x['flatpak_arch']=='x86_64' and x['flatpak_branch']=='master'
PY
parent=$(ostree --repo="$repo" rev-parse "$ref" 2>/dev/null || true)
if [[ -n "$parent" ]]; then
  # The previous ref was pulled and verified using the release key by the caller.
  prior_sha=$(ostree --repo="$repo" cat "$parent" "$metadata_path" | python3 -c 'import json,sys; print(json.load(sys.stdin)["source_commit"])')
fi
if [[ -z "$parent" || "$prior_sha" != "$source_sha" ]]; then
  flatpak build-commit-from --src-repo="$scratch/input" --src-ref="$ref" \
    --no-update-summary --gpg-sign="$fingerprint" --force "$repo" "$ref"
fi
release_commit=$(ostree --repo="$repo" rev-parse "$ref")
# Compare the published payload's OSTree tree checksums, not the separately signed commit metadata.
for loc in "$repo" "$scratch/input"; do
  head=$(ostree --repo="$loc" rev-parse "$ref")
  ostree --repo="$loc" ls --checksum "$head" / | awk 'NR==1 {print $5, $6}' > "$scratch/$(basename "$loc").tree"
done
cmp "$scratch/$(basename "$repo").tree" "$scratch/input.tree"
ostree --repo="$repo" cat "$release_commit" "$metadata_path" | cmp "$scratch/hook.json" -
# Keep the legacy signed summary and generate the standard signed Flatpak index.
flatpak build-update-repo --gpg-sign="$fingerprint" --generate-static-deltas "$repo"
for item in summary summary.sig summary.idx summary.idx.sig; do test -s "$repo/$item"; done
index_digest=$(sha256sum "$repo/summary.idx" | cut -d' ' -f1)
[[ "$index_digest" =~ ^[0-9a-f]{64}$ ]]
# Modern clients prefer this immutable, content-addressed signature.
cmp "$repo/summary.idx.sig" "$repo/summaries/$index_digest.idx.sig"
ostree --repo="$repo" rev-parse appstream2/x86_64
if [[ -n "$parent" && "$release_commit" != "$parent" ]]; then
  ostree --repo="$repo" static-delta list | grep -Fx "$parent-$release_commit"
fi
printf '%s\n' "$release_commit"
