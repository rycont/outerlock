#!/usr/bin/env python3
"""Sign the one release document that names every platform's artifact.

Each channel still ships its own signed manifest so the installed clients keep
working; the document is what a current client reads, and it carries the same
artifact digests.
"""
import argparse
import base64
import json
from pathlib import Path
import subprocess
import tempfile
import time

CHANNELS = {
    "android-runtime": "android-arm64",
    "linux-runtime": "linux-x86_64",
    "android-shell": "android-shell-apk",
}

def unpadded(raw):
    return base64.b64decode(raw + "=" * (-len(raw) % 4), altchars=b"-_", validate=True)

def encode(raw):
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")

parser = argparse.ArgumentParser()
parser.add_argument("--publish", type=Path, required=True)
parser.add_argument("--signer", type=Path, required=True)
parser.add_argument("--key", type=Path, required=True)
parser.add_argument("--ttl", type=int, default=14 * 86400)
# The document names every platform, but a run only builds the ones it changed.
# Slots this run does not build are carried over from the published document, so
# a runtime-only release never drops the shell slot.
parser.add_argument("--previous", type=Path)
args = parser.parse_args()
assert 0 < args.ttl <= 31 * 86400

platforms = {}
release_sequence = 0
for channel, target in CHANNELS.items():
    source = args.publish / channel / "manifest-v2.json"
    if not source.is_file():
        continue
    envelope = json.loads(source.read_bytes())
    assert set(envelope) == {"manifest", "signature"}
    inner = json.loads(unpadded(envelope["manifest"]))
    assert inner["target"] == target
    artifact = next((args.publish / channel).glob(f"outerlock-{inner['sequence']}-{inner['sha256']}.*"))
    platforms[target] = {
        "sequence": inner["sequence"],
        "package": inner["package"],
        "shell_abi": inner["shell_abi"],
        "path": f"{channel}/{artifact.name}",
        "size": inner["size"],
        "sha256": inner["sha256"],
    }
    if channel != "android-shell":
        assert release_sequence == 0 or release_sequence == inner["sequence"]
        release_sequence = inner["sequence"]
if args.previous is not None and args.previous.is_file():
    previous = json.loads(unpadded(json.loads(args.previous.read_bytes())["manifest"]))
    for channel, target in CHANNELS.items():
        if target in platforms:
            continue
        entry = previous.get("platforms", {}).get(target)
        if entry is None:
            continue
        assert set(entry) == {"sequence", "package", "shell_abi", "path", "size", "sha256"}
        assert entry["path"].split("/", 1)[0] == channel
        platforms[target] = entry
assert platforms and release_sequence > 0

now = int(time.time())
document = {"version": 3, "issued_at": now, "expires_at": now + args.ttl, "platforms": platforms}
raw = json.dumps(document, separators=(",", ":"), sort_keys=True).encode()
with tempfile.TemporaryDirectory(prefix="outerlock-version-") as tmp:
    message = Path(tmp) / "message"
    message.write_bytes(raw)
    signature = subprocess.check_output([str(args.signer.resolve()), str(args.key), str(message)])
assert 8 <= len(signature) <= 72
envelope = json.dumps({"manifest": encode(raw), "signature": encode(signature)}, separators=(",", ":")) + "\n"
out = args.publish / "version"
out.mkdir(parents=True, exist_ok=True)
(out / f"v{release_sequence}.json").write_text(envelope)
(out / "current.json").write_text(envelope)
print(f"version document for sequence {release_sequence}: {', '.join(sorted(platforms))}")
