# Outerlock

기존 앱을 이식하지 않은 Rust + Slint 앱입니다. Linux와 Android에서 같은 소유자 인증, 시간 잔액, 사회적 상황 모드 조작을 씁니다. Android에서만 해당 기기의 앱 잠금을 집행하고 집 위치를 등록합니다. 설정에는 긴급 잠금 해제 항목이 있지만 행에 사용 불가 상태를 표시하고 실제 해제는 하지 않습니다.

로그인 여부와 무관하게 같은 홈을 사용하며 우하단에서 설정을 열 수 있습니다. 로그아웃 홈에는 패스키 로그인 카드와 설정 뱃지만 보입니다. Linux는 시스템 브라우저의 WebAuthn을, Android는 Credential Manager를 사용합니다. 앱이 직접 서버에서 로그인 요청을 시작하고 패스키 응답을 제출합니다. 승인 전 다시 누르면 이전 시도를 대신합니다. 새 패스키 등록, 연결 코드, 쿠키, 로그인 폴링, 토큰 갱신은 이 앱에 없습니다.

로그인 후 같은 홈에 잔액과 잠금 상태를 표시합니다. 잠금 해제와 약속 종료 뱃지는 약속모드에서만 표시합니다. 이미 잠금이 풀려 있으면 약속모드 여부와 관계없이 지금 잠그기 뱃지를 표시합니다. 긴급 잠금 해제는 사용할 수 없고, Android의 집 위치 등록은 로그인 없이도 이 기기에서 할 수 있습니다.

## Linux

Rust 1.95 이상, Cargo, Fontconfig 개발 파일을 준비합니다. 브라우저 열기에 `xdg-utils`, 로그인 저장에 Secret Service와 `secret-tool`, 잠금 상태 알림에 `notify-send`가 필요합니다.

```sh
cargo test --locked
cargo run --locked --bin outerlock
```

실제 계정, 네트워크, 잠금 상태를 건드리지 않는 화면 예시:

```sh
cargo run --locked --example ui-preview -- phone 280 650
cargo run --locked --example ui-preview -- login 380 530
cargo run --locked --example ui-preview -- registered 390 650
```

설정 및 홈 카드 목업: `connections-desktop`, `connections-off`, `connections-on`, `phone`, `setup-shizuku` 모드를 같은 `ui-preview` 예제에 전달합니다. 설치 명령어·확장 링크·Shizuku 상태는 목업용이며 미리보기에서 실제 연결은 하지 않습니다. 하나의 동작을 하는 홈 카드는 카드 전체로, 설정은 행 전체로 누릅니다. PC의 명령어 차단과 브라우저 확장은 설정에만 있습니다. 명령어 차단 상세에는 명령어 복사와 설치 확인이 있습니다.

서명된 런타임 교체와 GitHub Actions 릴리스 절차: [런타임 업데이트](hot-update/RELEASE.md).

## 패스키 배포 계약

Worker가 `web/passkey/index.html`을 같은 RP 오리진 `https://outerlock.rycont.workers.dev/auth/passkeys/app`에서 그대로 서빙합니다. 서버 API 호출은 앱만 합니다. Worker의 기존 브라우저 및 구버전 앱 경로는 신규 설치와 전환을 확인할 때까지 유지합니다. 패스키를 모두 잃었을 때는 별도 고정 키가 아니라 Worker 배포 권한으로 등록을 다시 열어 복구합니다. 이 저장소에서 운영 등록을 닫거나 Worker를 배포하지 않습니다.

Linux 설치에 `desktop/dev.rycont.Outerlock.desktop`을 `${XDG_DATA_HOME:-$HOME/.local/share}/applications/`에 넣고, `outerlock` 바이너리가 설치 대상의 `PATH`에 있게 합니다. 설치 프로그램이 `xdg-mime default dev.rycont.Outerlock.desktop x-scheme-handler/outerlock`를 실행합니다. 콜백은 활성 요청에 해당하는 사용자 전용 `XDG_RUNTIME_DIR` 소켓으로만 보냅니다. 브라우저가 자동 복귀를 막으면 웹 페이지의 ‘Outerlock으로 돌아가기’를 누릅니다.

로그인 세션은 서버가 주는 30일짜리 베어러이고 갱신하지 않습니다. 앱은 로그인에 성공하면 그 세션을 기기 보안 저장소(Android는 Keystore로 감싼 SharedPreferences, Linux는 Secret Service)에 넣고, 다음 실행에서 그 세션으로 바로 홈을 엽니다. 저장된 세션이 만료됐거나 서버가 401을 주면 그때 로그인 카드가 나타납니다. Android에서 이미 등록된 푸시 수신과 기기의 기본 잠금 집행은 세션과 분리합니다. 만료 후 재로그인 전까지 집 도착 시 서버의 약속모드 종료와 새 푸시 토큰 등록은 보장하지 않습니다.

## Android arm64

Credential Manager의 공개키 로그인만 사용하고 브라우저로 넘기지 않습니다. 릴리스 앱 ID는 `dev.rycont.outerlock`, 디버그 앱 ID는 `dev.rycont.outerlock.slint`입니다. 운영 Digital Asset Links는 릴리스 ID와 기존 인증서 SHA-256 `60:A0:15:94:33:D5:E2:C8:B9:AB:74:66:C9:E0:F4:1A:32:A6:6D:66:64:4E:05:B6:B3:30:F0:0B:DC:5C:D9:54`에 연결돼 있습니다. 외부 릴리스 서명 뒤 SDK의 `apksigner verify --print-certs`로 지문을 확인하고 기존 앱보다 높은 버전 코드를 정해야 합니다. 디버그 APK로 운영 패스키를 검증할 수 없습니다.

Slint의 공식 Android NativeActivity 백엔드(`backend-android-activity-06`)를 사용합니다. JDK 21, Gradle 9.1.0, Android SDK 36, Build Tools 36, Android NDK가 필요합니다. 아래 예시는 Linux x86-64, NDK r30, Android 8.0(API 26) 이상 기준입니다. `gradle`은 설치된 Gradle 9.1.0 실행 파일을 사용합니다.

```sh
export ANDROID_NDK_HOME="$ANDROID_HOME/ndk/30.0.16248370"
ndk_bin="$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/linux-x86_64/bin"
export CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER="$ndk_bin/aarch64-linux-android26-clang"
export CC_aarch64_linux_android="$ndk_bin/aarch64-linux-android26-clang"
export CXX_aarch64_linux_android="$ndk_bin/aarch64-linux-android26-clang++"
export AR_aarch64_linux_android="$ndk_bin/llvm-ar"
rustup target add aarch64-linux-android
cargo build --locked --release --lib --target aarch64-linux-android
root="$PWD"
(cd android && gradle :app:assembleDebug \
  -PouterlockNativeLib="$root/target/aarch64-linux-android/release/libouterlock.so")
```

위 APK는 Firebase 앱 구성과 Shizuku `rish`가 없는 빌드 점검용입니다. 실제 기기 테스트용 구성에는 다음이 필요합니다.

- **Firebase:** 확정된 application ID로 등록한 앱의 `google-services.json`을 `android/app/`에 둡니다. 소스의 ID는 임시 `dev.rycont.outerlock.slint`입니다. FCM HTTP v1 발송 자격은 서버에서만 사용합니다. 앱은 현재 `POST /api/device/push-token`에 owner bearer와 FCM 등록 토큰을 보냅니다. 운영 계약과 등록이 끝나야 푸시가 동작합니다.
- **Shizuku:** 확인한 공식 릴리스에서 가져온 `rish_shizuku.dex`의 해시를 확인하고 Gradle에 `-PouterlockRishDex=/absolute/path/rish_shizuku.dex`로 전달합니다. 기기에서 Shizuku가 실행 중이고 이 앱이 승인되어 있어야 합니다. 별도 AIDL 구현은 없습니다. Android 앱 목록 접근 권한은 설치된 잠금 대상만 골라내는 데 씁니다.
- **출시:** 기존 패키지를 교체 설치하려면 같은 application ID 및 같은 서명 계보가 필요합니다. 운영 서명 설정과 배포는 이 소스 인계 범위에 포함하지 않았습니다.

푸시 내용은 정책이 아니라 갱신 신호입니다. 앱은 `/locked`를 읽은 뒤 적용합니다. `/lock`에서 확인한 남은 시간은 Android가 허용하는 알람으로 다시 확인하며, 정확 알람이나 상시 실행 서비스는 요청하지 않습니다. 절전·강제 종료·푸시 지연이 있으면 시각을 보장할 수 없습니다. 집 위치의 좌표와 기기 내부의 등록 식별자는 휴대폰에만 저장합니다. 집에서 나갔다가 들어온 것을 휴대폰이 감지하면, 그때 연결 중인 경우에만 기존 모드 끄기와 같은 요청을 한 번 시도합니다. 서버로 도착 사실이나 좌표, 등록 ID를 따로 보내지 않고, 오프라인이나 오류 때에는 쌓아뒀다가 보내지 않습니다. 미등록이면 홈에 현재 위치를 집으로 설정하는 카드가 나타납니다. 홈의 카드 또는 Android 설정의 `현재 위치를 집으로 설정` 행을 누르면 별도 화면 없이 이 휴대폰의 위치를 등록합니다. 이미 등록한 위치가 있으면 새 위치로 바꿉니다. Desktop에는 집 위치 항목이 없습니다.

홈의 열림 대상 카드는 소유자로 인증한 `GET /api/device/open-targets` 응답에서 현재 열려 있는 대상과 공통 만료 시각을 읽습니다. 전체 열림은 닫히는 시각만 보여주고, 부분 열림은 종류별 아이콘과 대상 이름도 보여줍니다. Android에서는 해당 기기에서 해제하는 앱을 먼저 표시하고, 설치된 앱 이름은 Android PackageManager에서 읽습니다. 설치 이름을 찾을 수 없으면 패키지 이름으로 표시합니다. 만료되거나 목록이 비거나 응답을 읽지 못하면 카드를 숨깁니다. 이 조회는 화면 표시 전용이며 Android 잠금 집행과 분리됩니다. 사회적 상황 모드가 켜졌다는 서버 응답을 받으면 별도 홈 카드에서 약속모드가 켜져 있다고 표시합니다. 모드 자체에는 만료 시각이 없습니다. `지금 잠그기`는 소유자로 조회한 `/api/device/lock`의 `204` 응답에 담긴 ETag가 있을 때만 사용할 수 있습니다. 클릭한 화면의 ETag를 `If-Match`에 담아 빈 POST를 한 번 보내며, 충돌이나 응답 유실에도 다시 보내지 않고 상태만 조회합니다. 응답 성공은 서버 정책의 잠김을 뜻하며, 기기의 적용은 별도로 확인합니다.

## 확인 범위

- Linux 단위 테스트, 오프라인 화면 렌더, Android arm64 Rust/JNI 링크와 Android 디버그 APK 조립을 확인했습니다.
- 실제 패스키 로그인, Firebase 푸시 수신, Shizuku 잠금 집행, 위치 진입 및 재설정, Android 메모리 사용량은 기기에서 확인하지 않았습니다.
- 새 긴급 해제는 실제 Shizuku 기기에서 정책 적용과 재잠금, 적용 상태 읽기, 기한 만료, 앱 종료와 절전 뒤 복구를 검증할 때까지 꺼져 있습니다. 서버에 긴급 해제 적용 확인을 보내지 않습니다. 기존 운영 클라이언트는 건드리지 않았습니다.

## 참고

- Slint Android: https://docs.slint.dev/latest/docs/slint/guide/platforms/mobile/android/
- 화면 문구: https://seed-design.io/llms/foundations/writing.txt
- SUIT v2.0.5: `ui/fonts/OFL.txt`
- Phosphor Icons 2.1.1: `ui/icons/LICENSE`
