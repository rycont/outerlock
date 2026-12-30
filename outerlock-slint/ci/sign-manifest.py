#!/usr/bin/env python3
"""Prepare one immutable binary and its signed, detached release envelope."""
import argparse
import base64
import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import tempfile
import time

TARGETS = {
    "android-arm64": ("android-runtime", "dev.rycont.outerlock", ".so"),
    "android-x86_64-diagnostic": ("android-emulator-runtime", "dev.rycont.outerlock.slint", ".so"),
    "linux-x86_64": ("linux-runtime", "dev.rycont.Outerlock", ".elf"),
    "android-shell-apk": ("android-shell", "dev.rycont.outerlock", ".apk"),
}

def encode(raw):
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")

parser = argparse.ArgumentParser()
parser.add_argument("--target", choices=TARGETS, required=True)
parser.add_argument("--sequence", type=int, required=True)
parser.add_argument("--artifact", type=Path, required=True)
parser.add_argument("--signer", type=Path, required=True)
parser.add_argument("--key", type=Path, required=True)
parser.add_argument("--out", type=Path, required=True)
parser.add_argument("--ttl", type=int, default=14 * 86400)
args = parser.parse_args()
assert 0 < args.sequence <= 9_007_199_254_740_991
assert 0 < args.ttl <= 31 * 86400
channel, package, suffix = TARGETS[args.target]
size = args.artifact.stat().st_size
assert 64 <= size <= (128 if suffix == ".apk" else 64) * 1024 * 1024, size
artifact_hash = hashlib.sha256()
with args.artifact.open("rb") as handle:
    for chunk in iter(lambda: handle.read(1024 * 1024), b""):
        artifact_hash.update(chunk)
digest = artifact_hash.hexdigest()
now = int(time.time())
manifest = {"version": 2, "sequence": args.sequence, "target": args.target, "package": package,
            "shell_abi": 1, "size": size, "sha256": digest, "issued_at": now, "expires_at": now + args.ttl}
raw = json.dumps(manifest, separators=(",", ":"), sort_keys=True).encode()
with tempfile.TemporaryDirectory(prefix="outerlock-sign-") as tmp:
    payload = Path(tmp) / "message"
    payload.write_bytes(raw)
    sig = subprocess.check_output([str(args.signer.resolve()), str(args.key), str(payload)])
assert 8 <= len(sig) <= 72
out = args.out / channel
out.mkdir(parents=True, exist_ok=True)
shutil.copyfile(args.artifact, out / f"outerlock-{args.sequence}-{digest}{suffix}")
(out / "manifest-v2.json").write_text(json.dumps({"manifest": encode(raw), "signature": encode(sig)}, separators=(",", ":")) + "\n")
