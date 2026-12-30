#!/usr/bin/env python3
"""Copy one platform's published artifact into the release staging directory.

A platform whose sources did not change keeps shipping the bytes already in the
release slot: artifacts are immutable and named by their digest, so only the
signed envelope around them changes. Refuses anything but the exact digest the
current signed document names.
"""
import argparse
import base64
import hashlib
import json
import sys
import urllib.request
from pathlib import Path

ORIGIN = "https://outerlock.rycont.workers.dev"
# The origin answers plain clients; urllib's default agent is refused.
HEADERS = {"User-Agent": "outerlock-release/1"}


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--target", required=True, choices=["linux-x86_64", "android-arm64"])
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    with urllib.request.urlopen(urllib.request.Request(f"{ORIGIN}/releases/version/current.json", headers=HEADERS), timeout=30) as response:
        document = json.load(response)
    payload = json.loads(base64.urlsafe_b64decode(document["manifest"] + "=" * (-len(document["manifest"]) % 4)))
    entry = payload["platforms"][args.target]
    with urllib.request.urlopen(urllib.request.Request(f"{ORIGIN}/releases/{entry['path']}", headers=HEADERS), timeout=120) as response:
        data = response.read()
    if hashlib.sha256(data).hexdigest() != entry["sha256"] or len(data) != entry["size"]:
        print(f"published artifact for {args.target} does not match its signed digest", file=sys.stderr)
        return 1
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_bytes(data)
    print(f"{args.target}: reused {entry['path']} ({len(data)} bytes, sequence {entry['sequence']})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
