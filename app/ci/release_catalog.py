#!/usr/bin/env python3
"""The catalog the Worker serves at /releases/manifest.

The signed release document is the only authority on what was published: every
slot it names, its size and its digest. This module turns that document into the
catalog, so a publisher writes the slots it just built and carries the rest over
instead of each writer owning one key by hand.

The browser extension is not part of the signed document; its slot is carried
over from whatever the catalog already had, and a publisher that does not build
the extension never touches it.
"""
import re

EXTENSION_SLOT = "zen"

_URL = re.compile(r"^/releases/[a-z0-9-]+/[A-Za-z0-9._-]+$")


def slot(entry):
    """One catalog entry for one signed slot."""
    path = entry["path"]
    if not isinstance(path, str) or not _URL.match(f"/releases/{path}"):
        raise RuntimeError(f"signed slot has an unusable path: {path!r}")
    sequence = entry["sequence"]
    if not isinstance(sequence, int) or sequence < 1:
        raise RuntimeError(f"signed slot has an unusable sequence: {sequence!r}")
    sha256 = entry["sha256"]
    if not isinstance(sha256, str) or not re.fullmatch(r"[0-9a-f]{64}", sha256):
        raise RuntimeError(f"signed slot has an unusable digest: {sha256!r}")
    size = entry["size"]
    if not isinstance(size, int) or size < 1:
        raise RuntimeError(f"signed slot has an unusable size: {size!r}")
    return {
        "versionCode": sequence,
        "versionName": f"v{sequence}",
        "url": f"/releases/{path}",
        "sha256": sha256,
        "size": size,
    }


def catalog(document, existing=None):
    """The catalog after a release: every slot the document names, plus the
    extension slot the catalog already had."""
    platforms = document.get("platforms")
    if not isinstance(platforms, dict) or not platforms:
        raise RuntimeError("signed document names no platforms")
    next_catalog = {}
    for target, entry in platforms.items():
        if not isinstance(entry, dict):
            raise RuntimeError(f"signed slot is not an object: {target}")
        next_catalog[target] = slot(entry)
    carried = existing if isinstance(existing, dict) else {}
    extension = carried.get(EXTENSION_SLOT)
    if isinstance(extension, dict):
        next_catalog[EXTENSION_SLOT] = extension
    return next_catalog


def with_install_apk(existing, slot_name, version_code, version_name, url, sha256, size):
    """The catalog after publishing an install APK that was not part of a signed
    release: only that slot changes."""
    next_catalog = dict(existing) if isinstance(existing, dict) else {}
    next_catalog[slot_name] = {
        "versionCode": version_code,
        "versionName": version_name,
        "url": url,
        "sha256": sha256,
        "size": size,
    }
    return next_catalog
