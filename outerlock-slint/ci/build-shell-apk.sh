#!/usr/bin/env bash
# Builds and signs the shell APK in the Android job, next to the bootstrap
# library it wraps. The signing job then only signs manifests, which is what
# keeps the release inside its time budget.
set -euo pipefail
umask 077
source ci/apk-signing.sh
: "${ANDROID_CERT_SHA256:?}" "${APK_KEYSTORE_B64:?}" "${APK_STORE_PW:?}" "${APK_SIGNING_ALIAS:?}"
: "${SHELL_VERSION_CODE:?}" "${OUTPUT:?}" "${BOOTSTRAP:?}" "${RISH_DEX_B64:?}" "${OUTERLOCK_GRADLE:?}"
[[ "$ANDROID_CERT_SHA256" =~ ^[0-9a-f]{64}$ ]]
work=$(mktemp -d "$RUNNER_TEMP/outerlock-shell.XXXXXXXX")
config=android/app/google-services.json
test ! -e "$config"
trap 'rm -rf -- "$work"; rm -f -- "$config"' EXIT
printf '%s' "$APK_KEYSTORE_B64" | base64 -d >"$work/android.p12"
export APK_STORE_PW APK_SIGNING_ALIAS
cert="$work/apk-signing-cert.pem"
export_apk_certificate "$work/android.p12" "$cert"
test "$(apk_cert_sha256 "$cert")" = "$ANDROID_CERT_SHA256"
if [[ -f android/apk-signing-cert.pem ]]; then
  test "$(apk_cert_sha256 android/apk-signing-cert.pem)" = "$ANDROID_CERT_SHA256"
fi
if [[ -n "${FIREBASE_CONFIG_B64:-}" ]]; then printf '%s' "$FIREBASE_CONFIG_B64" | base64 -d >"$config"; fi
printf '%s' "$RISH_DEX_B64" | base64 -d >"$work/rish_shizuku.dex"
test -s "$work/rish_shizuku.dex"
(cd android && "$OUTERLOCK_GRADLE" --no-daemon :app:assembleRelease \
  -PouterlockBootstrapLib="$BOOTSTRAP" \
  -PouterlockRishDex="$work/rish_shizuku.dex" \
  -PouterlockAllowMissingExtras=true \
  -PouterlockReleaseVersionCode="$SHELL_VERSION_CODE")
build_tools="$ANDROID_HOME/build-tools/36.0.0"
sign_and_verify_apk "$work/android.p12" "$cert" \
  android/app/build/outputs/apk/release/app-release-unsigned.apk \
  "$OUTPUT/outerlock-shell.apk"
"$build_tools/aapt" dump badging "$OUTPUT/outerlock-shell.apk" \
  | grep -F "package: name='dev.rycont.outerlock' versionCode='$SHELL_VERSION_CODE'"
unzip -l "$OUTPUT/outerlock-shell.apk" | grep 'lib/arm64-v8a/libouterlock_bootstrap.so'
unzip -l "$OUTPUT/outerlock-shell.apk" | grep -F 'assets/rish_shizuku.dex'
if unzip -l "$OUTPUT/outerlock-shell.apk" | grep -F 'lib/arm64-v8a/libouterlock.so'; then exit 1; fi
