#!/usr/bin/env python3
"""Publish only the three new R2 namespaces; promote the signed pointer last."""
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import sys
import tempfile
import urllib.request

CONTEXT = b"Outerlock runtime release manifest v2\x00"
CHANNELS = {
    "android-runtime": ("android-arm64", "dev.rycont.outerlock", ".so"),
    "linux-runtime": ("linux-x86_64", "dev.rycont.Outerlock", ".elf"),
    "android-shell": ("android-shell-apk", "dev.rycont.outerlock", ".apk"),
}

class NoRedirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None

opener = urllib.request.build_opener(NoRedirects)

def unpadded(raw):
    assert re.fullmatch(r"[A-Za-z0-9_-]+", raw)
    return base64.b64decode(raw + "=" * (-len(raw) % 4), altchars=b"-_", validate=True)

account = os.environ["CLOUDFLARE_ACCOUNT_ID"]
bucket = os.environ["R2_BUCKET"]
if not re.fullmatch(r"[a-f0-9]{32}", account) or bucket != "outerlock-releases":
    raise RuntimeError("Unexpected Cloudflare account or R2 bucket; deployment stopped")
if not os.environ.get("CLOUDFLARE_API_TOKEN"):
    raise RuntimeError("Missing Cloudflare R2 REST API token; deployment stopped")
expected_cert_sha256 = os.environ["ANDROID_CERT_SHA256"]
if not re.fullmatch(r"[a-f0-9]{64}", expected_cert_sha256):
    raise RuntimeError("Invalid APK certificate SHA-256; deployment stopped")


def cf(operation, *arguments):
    result = subprocess.run(
        ["cf", "-q", "r2", "objects", operation, "--bucket-name", bucket, *arguments],
        capture_output=True,
        timeout=180,
    )
    if result.returncode:
        raise RuntimeError(f"Cloudflare R2 {operation} failed; deployment stopped")
    return result.stdout


def exact_object(key):
    # Use an authenticated list to establish absence; do not interpret an
    # authorization/network error (or an unexpected prefix match) as missing.
    records = json.loads(cf("list", "--prefix", key, "--per-page", "2"))
    if records == []:
        return None
    if not isinstance(records, list):
        raise RuntimeError(f"Unexpected R2 listing for {key}; deployment stopped")
    exact = [item for item in records if isinstance(item, dict) and item.get("key") == key]
    if len(exact) != 1:
        raise RuntimeError(f"Ambiguous R2 listing for {key}; deployment stopped")
    return exact[0]


def put(key, path, content_type):
    cf("put", key, "--file", str(path), "--content-type", content_type)


def current_sequence(key, channel, der, current_file):
    existing = exact_object(key)
    if existing is None:
        return 0
    size = existing.get("size")
    if type(size) is not int or not 1 <= size <= 8192:
        raise RuntimeError(f"Invalid pointer size for {channel}; deployment stopped")
    contents = cf("get", key, "--text")
    if not 1 <= len(contents) <= 8193:
        raise RuntimeError(f"Invalid pointer response for {channel}; deployment stopped")
    current_file.write_bytes(contents)
    manifest, _ = details(current_file, channel, der)
    return manifest["sequence"]


def require_newer(incoming, pointer, channel, der, file):
    if incoming["sequence"] <= current_sequence(pointer, channel, der, file):
        raise RuntimeError(f"Release number must increase for {channel}; deployment stopped")

def details(directory, channel, public_der):
    env = json.loads(directory.read_bytes())
    assert set(env) == {"manifest", "signature"}
    raw = unpadded(env["manifest"])
    signature = unpadded(env["signature"])
    assert 8 <= len(signature) <= 72 and 0 < len(raw) <= 4096
    with tempfile.TemporaryDirectory(prefix="outerlock-manifest-verify-") as temp:
        message = Path(temp) / "body"
        signed = Path(temp) / "signature"
        message.write_bytes(CONTEXT + raw)
        signed.write_bytes(signature)
        subprocess.run(["openssl", "dgst", "-sha256", "-verify", str(public_der), "-keyform", "DER",
                        "-signature", str(signed), str(message)], check=True, stdout=subprocess.PIPE)
    payload = json.loads(raw)
    target, package, suffix = CHANNELS[channel]
    assert payload["target"] == target and payload["package"] == package and payload["version"] == 2
    assert payload["shell_abi"] == 1
    assert type(payload["sequence"]) is int and payload["sequence"] > 0
    maximum_size = (128 if channel == "android-shell" else 64) * 1024 * 1024
    assert type(payload["size"]) is int and 64 <= payload["size"] <= maximum_size
    assert re.fullmatch(r"[0-9a-f]{64}", payload["sha256"])
    return payload, f"outerlock-{payload['sequence']}-{payload['sha256']}{suffix}"

def public_object(key, timeout):
    # Read the exact object from the production Worker, not a prior cached
    # response for this key. The Worker resolves the object by pathname.
    uri = f"https://outerlock.rycont.workers.dev/releases/{key}?outerlock-check={secrets.token_hex(12)}"
    request = urllib.request.Request(
        uri,
        headers={
            "Cache-Control": "no-cache",
            # Cloudflare's bot rules reject the default Python-urllib agent.
            "User-Agent": "outerlock-release-publisher/1",
        },
    )
    return opener.open(request, timeout=timeout)


def public_hash(key, size):
    with public_object(key, timeout=90) as response:
        hash_ = hashlib.sha256()
        remaining = size
        while remaining:
            part = response.read(min(128 * 1024, remaining))
            if not part:
                raise RuntimeError(f"public artifact truncated: {key}")
            remaining -= len(part)
            hash_.update(part)
        if response.read(1):
            raise RuntimeError(f"public artifact too large: {key}")
        return hash_.hexdigest()

base = Path(sys.argv[1])
with tempfile.TemporaryDirectory(prefix="outerlock-release-publish-") as tmp:
    root = Path(tmp)
    der = root / "pub.der"
    cert = base / "apk-signing-cert.pem"
    if not cert.is_file():
        # The signed artifact carries no certificate; the committed public one
        # is the certificate the build baked in, checked below either way.
        cert = Path(__file__).resolve().parent.parent / "android" / "apk-signing-cert.pem"
    cert_der = subprocess.check_output(["openssl", "x509", "-in", str(cert), "-outform", "DER"])
    if hashlib.sha256(cert_der).hexdigest() != expected_cert_sha256:
        raise RuntimeError("Build certificate does not match the production APK signer fingerprint")
    spki_pem = subprocess.check_output(["openssl", "x509", "-in", str(cert), "-pubkey", "-noout"])
    der.write_bytes(subprocess.check_output(["openssl", "pkey", "-pubin", "-outform", "DER"], input=spki_pem))
    plan = []
    # A runtime-only release signs no shell manifest, so the artifact decides which
    # slots exist. OUTERLOCK_SKIP_CHANNELS stays as an explicit override.
    skipped = {name for name in os.environ.get("OUTERLOCK_SKIP_CHANNELS", "").split(",") if name}
    for channel in CHANNELS:
        source = base / channel / "manifest-v2.json"
        if channel in skipped or not source.is_file():
            continue
        incoming, filename = details(source, channel, der)
        artifact = base / channel / filename
        assert artifact.stat().st_size == incoming["size"]
        with artifact.open("rb") as handle:
            digest = hashlib.sha256()
            for block in iter(lambda: handle.read(128 * 1024), b""):
                digest.update(block)
            assert digest.hexdigest() == incoming["sha256"]
        pointer = f"{channel}/manifest-v2.json"
        require_newer(incoming, pointer, channel, der, root / channel)
        plan.append((channel, source, incoming, filename, artifact, pointer))
    for channel, _, incoming, filename, artifact, _ in plan:
        key = f"{channel}/{filename}"
        # SHA-addressed payloads are never intentionally overwritten. A prior
        # upload is reused only after its public bytes match the signed digest.
        if exact_object(key) is None:
            put(key, artifact, "application/octet-stream")
        if public_hash(key, incoming["size"]) != incoming["sha256"]:
            raise RuntimeError(f"Public Worker artifact does not match {key}; no catalog promotion")
    # The release document names every platform. It goes up after the payloads
    # and before any pointer, so an installed client can always resolve it.
    document = base / "version" / "current.json"
    envelope = json.loads(document.read_bytes())
    assert set(envelope) == {"manifest", "signature"}
    doc = json.loads(unpadded(envelope["manifest"]))
    assert doc["version"] == 3 and set(doc) == {"version", "issued_at", "expires_at", "platforms"}
    expected = {}
    for channel, _, incoming, filename, _, _ in plan:
        expected[incoming["target"]] = {
            "sequence": incoming["sequence"], "package": incoming["package"],
            "shell_abi": incoming["shell_abi"], "path": f"{channel}/{filename}",
            "size": incoming["size"], "sha256": incoming["sha256"]}
    # The document also carries slots this run did not build (a runtime release
    # leaves the shell APK slot alone). Every slot this run did build must match
    # its signed manifest; the carried ones keep the entry they were signed with.
    for target, entry in expected.items():
        if doc["platforms"].get(target) != entry:
            raise RuntimeError("Release document does not match the signed manifests; deployment stopped")
    for target, entry in doc["platforms"].items():
        if target in expected:
            continue
        if not (isinstance(entry, dict) and set(entry) == {"sequence", "package", "shell_abi", "path", "size", "sha256"}):
            raise RuntimeError(f"Release document carries a malformed slot: {target}")
    release_sequence = max(item["sequence"] for target, item in expected.items()
                           if target != "android-shell-apk")
    # The server answers /releases/manifest from latest.json, and that is the only
    # surface a phone reads. A shell build refreshes its android slot here, with
    # the slots it does not own carried over untouched, so the two documents can
    # never disagree about the newest shell.
    shell = expected.get("android-shell-apk")
    if shell is not None:
        served = f"android/outerlock-{shell['sequence']}.apk"
        if exact_object(served) is None:
            put(served, base / shell["path"], "application/vnd.android.package-archive")
        if public_hash(served, shell["size"]) != shell["sha256"]:
            raise RuntimeError(f"Public shell artifact does not match {served}; deployment stopped")
        listed = json.loads(cf("list", "--prefix", "latest.json", "--per-page", "2") or "[]")
        manifest = {}
        if listed != []:
            manifest = json.loads(cf("get", "latest.json", "--text"))
        if not isinstance(manifest, dict):
            raise RuntimeError("latest.json is not an object; deployment stopped")
        manifest["android"] = {
            "versionCode": shell["sequence"],
            "versionName": f"v{shell['sequence']}",
            "url": f"/releases/{served}",
            "sha256": shell["sha256"],
            "size": shell["size"],
        }
        Path("/tmp/latest.json").write_text(json.dumps(manifest, indent=2) + "\n")
        put("latest.json", "/tmp/latest.json", "application/json")
    for key in (f"version/v{release_sequence}.json", "version/current.json"):
        if key.startswith("version/v") and exact_object(key) is not None:
            with public_object(key, timeout=20) as response:
                if response.read(8193) != document.read_bytes():
                    raise RuntimeError(f"Immutable release document differs: {key}")
        else:
            put(key, document, "application/json")
        with public_object(key, timeout=20) as response:
            if response.read(8193) != document.read_bytes():
                raise RuntimeError(f"Public release document could not be verified: {key}")
    print(f"Verified https://outerlock.rycont.workers.dev/releases/version/current.json")
    # Runtime pointers first, the shell pointer last: a client that updates its
    # shell still finds a runtime it can run.
    plan.sort(key=lambda item: item[0] == "android-shell")
    for channel, source, incoming, _, _, pointer in plan:
        # This repository's production workflow is the sole writer for the
        # three new pointers and serializes its jobs. This re-read is not CAS.
        require_newer(incoming, pointer, channel, der, root / channel)
        put(pointer, source, "application/json")
        with public_object(pointer, timeout=20) as response:
            if response.read(8193) != source.read_bytes():
                raise RuntimeError(f"Public signed catalog could not be verified: {pointer}")
        print(f"Verified https://outerlock.rycont.workers.dev/releases/{pointer}")
