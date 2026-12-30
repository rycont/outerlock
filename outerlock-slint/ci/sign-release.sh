#!/usr/bin/env bash
# Fan-in half of a release: the only job that holds the keystore and the release
# key. It builds and signs the shell APK from the bootstrap library the Android
# job produced, then signs the artifacts the two build jobs uploaded.
set -euo pipefail
umask 077
source ci/apk-signing.sh
: "${RUNNER_TEMP:?}" "${ANDROID_HOME:?}" "${OUTERLOCK_GRADLE:?}" "${ANDROID_CERT_SHA256:?}"
: "${APK_KEYSTORE_B64:?}" "${APK_STORE_PW:?}" "${APK_SIGNING_ALIAS:?}"
: "${ARTIFACTS:?artifact directory}" "${OUTPUT:?publish directory}"
FIREBASE_CONFIG_B64="${FIREBASE_CONFIG_B64:-}"
RISH_DEX_B64="${RISH_DEX_B64:-}"
RISH_DEX_SHA256="${RISH_DEX_SHA256:-}"
SHELL_RELEASE="${SHELL_RELEASE:-1}"
[[ "$SHELL_RELEASE" =~ ^[01]$ ]]
[[ "$RUNTIME_SEQUENCE" =~ ^[1-9][0-9]{0,12}$ ]]
[[ "$SHELL_RELEASE" = 0 || "${SHELL_VERSION_CODE:-}" =~ ^[1-9][0-9]{0,8}$ ]]
[[ -z "$RISH_DEX_SHA256" || "$RISH_DEX_SHA256" =~ ^[0-9a-f]{64}$ ]]
work="$RUNNER_TEMP/outerlock-release"
mkdir -p "$OUTPUT"
secrets_dir=$(mktemp -d "$work/private.XXXXXXXX")
config=android/app/google-services.json
test ! -e "$config"
trap 'rm -rf -- "$secrets_dir"; rm -f -- "$config"' EXIT
printf '%s' "$APK_KEYSTORE_B64" | base64 -d >"$secrets_dir/android.p12"
export APK_STORE_PW APK_SIGNING_ALIAS
cert="$work/apk-signing-cert.pem"
export_apk_certificate "$secrets_dir/android.p12" "$cert"
[[ "$ANDROID_CERT_SHA256" =~ ^[0-9a-f]{64}$ ]]
test "$(apk_cert_sha256 "$cert")" = "$ANDROID_CERT_SHA256"
# The build jobs baked this key in; signing with any other certificate would
# produce runtimes the launcher rejects.
if [[ -f android/apk-signing-cert.pem ]]; then
  test "$(apk_cert_sha256 android/apk-signing-cert.pem)" = "$ANDROID_CERT_SHA256"
fi
if [[ -n "$FIREBASE_CONFIG_B64" ]]; then printf '%s' "$FIREBASE_CONFIG_B64" | base64 -d >"$config"; fi
rish_args=()
if [[ -z "$RISH_DEX_B64" ]]; then
  printf 'OUTERLOCK_RISH_DEX_GZ_B64 is required: the shell cannot suspend apps without rish.\n' >&2
  exit 1
fi
printf '%s' "$RISH_DEX_B64" | base64 -d >"$secrets_dir/rish_shizuku.dex"
printf '%s  %s\n' "$RISH_DEX_SHA256" "$secrets_dir/rish_shizuku.dex" | sha256sum --check
rish_args=(-PouterlockRishDex="$secrets_dir/rish_shizuku.dex")
extras_args=()
if [[ -z "$FIREBASE_CONFIG_B64" || -z "$RISH_DEX_B64" ]]; then
  extras_args=(-PouterlockAllowMissingExtras=true)
fi
export_release_key "$secrets_dir/android.p12" "$cert" "$secrets_dir/release.pem"
# actions/download-artifact drops the executable bit the build jobs set.
chmod +x "$ARTIFACTS/outerlock-sign-p256" "$ARTIFACTS/outerlock-launcher"
signer="$ARTIFACTS/outerlock-sign-p256"
test -x "$signer"
# The APK only changes with the shell, so a runtime-only release publishes the
# runtimes alone and never touches Gradle.
if [[ "$SHELL_RELEASE" = 1 ]]; then
  # The Android job already built and signed the APK next to the bootstrap
  # library. Gradle here would repeat that work on the critical path.
  if [[ -n "${SHELL_APK:-}" ]]; then
    install -m644 "$SHELL_APK" "$OUTPUT/outerlock-shell.apk"
  else
    (cd android && "$OUTERLOCK_GRADLE" --no-daemon :app:assembleRelease \
      -PouterlockBootstrapLib="$ARTIFACTS/android-bootstrap.so" \
      "${rish_args[@]}" "${extras_args[@]}" \
      -PouterlockReleaseVersionCode="$SHELL_VERSION_CODE")
    build_tools="$ANDROID_HOME/build-tools/36.0.0"
    sign_and_verify_apk "$secrets_dir/android.p12" "$cert" android/app/build/outputs/apk/release/app-release-unsigned.apk "$OUTPUT/outerlock-shell.apk"
  fi
  build_tools="$ANDROID_HOME/build-tools/36.0.0"
  "$build_tools/aapt" dump badging "$OUTPUT/outerlock-shell.apk" | grep -F "package: name='dev.rycont.outerlock' versionCode='$SHELL_VERSION_CODE'"
  unzip -l "$OUTPUT/outerlock-shell.apk" | grep 'lib/arm64-v8a/libouterlock_bootstrap.so'
  unzip -l "$OUTPUT/outerlock-shell.apk" | grep 'lib/arm64-v8a/libouterlock_service.so'
  unzip -l "$OUTPUT/outerlock-shell.apk" | grep -F 'assets/rish_shizuku.dex'
  if unzip -l "$OUTPUT/outerlock-shell.apk" | grep -F 'lib/arm64-v8a/libouterlock.so'; then exit 1; fi
fi
python3 ci/sign-manifest.py --target android-arm64 --sequence "$RUNTIME_SEQUENCE" --artifact "$ARTIFACTS/android-runtime.so" --signer "$signer" --key "$secrets_dir/release.pem" --out "$OUTPUT"
python3 ci/sign-manifest.py --target linux-x86_64 --sequence "$RUNTIME_SEQUENCE" --artifact "$ARTIFACTS/linux-runtime" --signer "$signer" --key "$secrets_dir/release.pem" --out "$OUTPUT"
if [[ "$SHELL_RELEASE" = 1 ]]; then
  python3 ci/sign-manifest.py --target android-shell-apk --sequence "$SHELL_VERSION_CODE" --artifact "$OUTPUT/outerlock-shell.apk" --signer "$signer" --key "$secrets_dir/release.pem" --out "$OUTPUT"
fi
# The document must keep the slots this run did not build: a runtime-only
# release still has to name the published shell APK.
previous_args=()
previous="$work/previous-current.json"
if curl --fail --silent --show-error --location \
  -A outerlock-release/1 \
  "https://outerlock.rycont.workers.dev/releases/version/current.json" \
  -o "$previous"; then
  previous_args=(--previous "$previous")
fi
python3 ci/sign-version.py --publish "$OUTPUT" --signer "$signer" --key "$secrets_dir/release.pem" "${previous_args[@]}"
mkdir -p "$OUTPUT/install-linux"
install -Dm755 "$ARTIFACTS/outerlock-launcher" "$OUTPUT/install-linux/outerlock"
install -Dm644 desktop/dev.rycont.Outerlock.desktop "$OUTPUT/install-linux/"
