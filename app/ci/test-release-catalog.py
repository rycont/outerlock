#!/usr/bin/env python3
"""The catalog keeps every slot that was not published by the writer."""
import sys
from pathlib import Path
import unittest

sys.path.insert(0, str(Path(__file__).parent))
import release_catalog as catalog_module


def signed(platforms):
    return {"version": 3, "platforms": platforms}


def entry(sequence, path):
    return {"sequence": sequence, "path": path, "sha256": "b" * 64, "size": 4096}


FULL = signed({
    "android-arm64": entry(147, "android-runtime/outerlock-147-aa"),
    "android-shell-apk": entry(146, "android-shell/outerlock-146-bb.apk"),
    "linux-x86_64": entry(147, "linux-runtime/outerlock-147-cc"),
})

EXTENSION = {
    "versionCode": 1,
    "versionName": "1.5.0",
    "url": "/releases/zen/outerlock-1.5.0.xpi",
    "sha256": "c" * 64,
    "size": 13003,
}


class CatalogTest(unittest.TestCase):
    def test_a_signed_release_writes_every_slot_it_names(self):
        result = catalog_module.catalog(FULL, {"zen": EXTENSION})
        self.assertEqual(result["android-arm64"]["url"],
                         "/releases/android-runtime/outerlock-147-aa")
        self.assertEqual(result["linux-x86_64"]["versionCode"], 147)
        self.assertEqual(result["android-shell-apk"]["url"],
                         "/releases/android-shell/outerlock-146-bb.apk")

    def test_the_extension_slot_survives_a_release(self):
        result = catalog_module.catalog(FULL, {"zen": EXTENSION})
        self.assertEqual(result["zen"], EXTENSION)

    def test_a_shell_release_leaves_the_runtimes_alone(self):
        before = catalog_module.catalog(FULL, {"zen": EXTENSION})
        shell_only = signed({
            "android-shell-apk": entry(148, "android-shell/outerlock-148-dd.apk"),
            "android-arm64": FULL["platforms"]["android-arm64"],
            "linux-x86_64": FULL["platforms"]["linux-x86_64"],
        })
        after = catalog_module.catalog(shell_only, before)
        self.assertEqual(after["android-arm64"], before["android-arm64"])
        self.assertEqual(after["linux-x86_64"], before["linux-x86_64"])
        self.assertEqual(after["zen"], before["zen"])
        self.assertEqual(after["android-shell-apk"]["versionCode"], 148)

    def test_an_install_apk_changes_only_its_own_slot(self):
        before = catalog_module.catalog(FULL, {"zen": EXTENSION})
        after = catalog_module.with_install_apk(
            before, "android-shell-apk", 149, "v149",
            "/releases/android/outerlock-149.apk", "d" * 64, 512)
        for target in ("android-arm64", "linux-x86_64", "zen"):
            self.assertEqual(after[target], before[target])
        self.assertEqual(after["android-shell-apk"]["versionCode"], 149)

    def test_a_slot_with_a_bad_digest_is_refused(self):
        broken = signed({"android-arm64": {"sequence": 1, "path": "android-runtime/x",
                                           "sha256": "nothex", "size": 1}})
        with self.assertRaises(RuntimeError):
            catalog_module.catalog(broken, {})

    def test_a_slot_that_points_outside_the_release_space_is_refused(self):
        broken = signed({"android-arm64": {"sequence": 1, "path": "../secret",
                                           "sha256": "a" * 64, "size": 1}})
        with self.assertRaises(RuntimeError):
            catalog_module.catalog(broken, {})


if __name__ == "__main__":
    unittest.main()
