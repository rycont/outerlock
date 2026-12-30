#!/usr/bin/env bash
#_outerlock_ 빌드. Compose 전환 이후 Gradle이 정식 빌드다.
# 수동(aidl → kotlinc → javac → d8 → aapt2 → apksigner) 방식은 은퇴했다.
#
# 실행 JVM은 Android Studio JBR 21을 쓴다. 노트북 기본 JDK 26에서는 AGP가 안 돈다.
set -euo pipefail
cd "$(dirname "$0")"

export ORG_GRADLE_JAVA_HOME="${ORG_GRADLE_JAVA_HOME:-/opt/android-studio/jbr}"
./gradlew assembleRelease

echo
echo "완료: $(pwd)/app/build/outputs/apk/release/app-release.apk"
