#!/usr/bin/env python3
"""Publish the signed standalone APK to R2 and record it in latest.json.

The server reads the release manifest as `latest.json` in the same bucket it
serves artifacts from, so the APK has to appear in both places: the object under
`android/`, and the `android` entry of the manifest. Everything else in the
manifest is carried over untouched.

Usage: ci/publish-apk.py <apk-path> <version-code> <version-name>
Environment: CLOUDFLARE_ACCOUNT_ID, R2_BUCKET
"""
import json
import release_catalog
import os
import re
import subprocess
import sys
from pathlib import Path

account = os.environ["CLOUDFLARE_ACCOUNT_ID"]
bucket = os.environ["R2_BUCKET"]
if not re.fullmatch(r"[a-f0-9]{32}", account) or bucket != "outerlock-releases":
    raise RuntimeError("Unexpected Cloudflare account or R2 bucket; deployment stopped")

apk_path = Path(sys.argv[1])
version_code = int(sys.argv[2])
version_name = sys.argv[3]
if not 1 <= version_code <= 2_100_000_000:
    raise RuntimeError("Invalid APK version code; deployment stopped")
if not re.fullmatch(r"[A-Za-z0-9._+-]{1,80}", version_name):
    raise RuntimeError("Invalid APK version name; deployment stopped")


def cf(*arguments):
    result = subprocess.run(
        ["cf", "-q", "r2", "objects", *arguments, "--bucket-name", bucket],
        capture_output=True,
        timeout=180,
    )
    if result.returncode:
        raise RuntimeError(f"Cloudflare R2 {arguments[0]} failed; deployment stopped")
    return result.stdout


key = f"android/outerlock-{version_code}.apk"
size = apk_path.stat().st_size
sha256 = __import__("hashlib").sha256(apk_path.read_bytes()).hexdigest()

cf("put", key, "--file", str(apk_path), "--content-type", "application/vnd.android.package-archive")
print(f"uploaded {key} ({size} bytes, sha256 {sha256})")

# Establish absence through an authenticated listing: an authorization or
# network error on the object read must not look like "no manifest yet", or the
# android publish would rewrite latest.json and drop the desktop and zen slots.
listed = json.loads(cf("list", "--prefix", "latest.json", "--per-page", "2") or "[]")
if listed == []:
    manifest = {}
else:
    raw = cf("get", "latest.json", "--text").decode("utf-8")
    manifest = json.loads(raw)
if not isinstance(manifest, dict):
    raise RuntimeError("latest.json is not an object; deployment stopped")

# The install APK has its own slot: publishing it must not move the runtime a
# device runs, and it must not touch the extension the catalog already carries.
manifest = release_catalog.with_install_apk(
    manifest, "android-shell-apk", version_code, version_name,
    f"/releases/{key}", sha256, size)
Path("/tmp/latest.json").write_text(json.dumps(manifest, indent=2) + "\n")
cf("put", "latest.json", "--file", "/tmp/latest.json", "--content-type", "application/json")
print("latest.json android-shell-apk entry updated")
