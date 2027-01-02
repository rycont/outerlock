#!/usr/bin/env bash
set -euo pipefail
: "${ANDROID_HOME:?GitHub runner Android SDK location required}"
: "${RUNNER_TEMP:?runner scratch directory required}"
export JAVA_HOME="${JAVA_HOME_21_X64:-${JAVA_HOME:?JDK 21 required}}"
export PATH="$JAVA_HOME/bin:$ANDROID_HOME/cmdline-tools/latest/bin:$ANDROID_HOME/platform-tools:$PATH"
sdkmanager 'platform-tools' 'platforms;android-36' 'platforms;android-37' 'build-tools;36.0.0' 'ndk;30.0.16248370'
archive="$RUNNER_TEMP/gradle-9.1.0-bin.zip"
if [ ! -f "$archive" ]; then curl --fail --silent --show-error --location https://services.gradle.org/distributions/gradle-9.1.0-bin.zip -o "$archive"; fi
printf '%s  %s\n' a17ddd85a26b6a7f5ddb71ff8b05fc5104c0202c6e64782429790c933686c806 "$archive" | sha256sum --check
unzip -q -o "$archive" -d "$RUNNER_TEMP"
if [ -n "${GITHUB_ENV:-}" ]; then
    printf 'JAVA_HOME=%s\nOUTERLOCK_GRADLE=%s\nANDROID_NDK_HOME=%s\n' "$JAVA_HOME" "$RUNNER_TEMP/gradle-9.1.0/bin/gradle" "$ANDROID_HOME/ndk/30.0.16248370" >>"$GITHUB_ENV"
fi
