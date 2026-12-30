# app

Outerlock 클라이언트. Rust + Slint 하나로 안드로이드 앱과 리눅스 앱을 같이 만든다.
소유자 인증, 시간 잔액, 사회적상황모드, 잠금 집행이 모두 여기 있다.

## 하는 일

- `GET /locked`로 지금 잠겨야 하는 목록을 읽는다. 목록은 서버가 정하고 앱은 그대로 집행한다.
- 안드로이드: Shizuku 셸 서비스에 붙어 설치된 패키지만 서스펜드하고, 목록에 없는데 내려가 있는 앱은 되돌린다. Play Store는 서스펜드 대신 disable-user로 끈다.
- 리눅스: 같은 목록을 `outerlock.exec-deny`로 발행한다. 호스트 preload 훅이 실행 시점에 막는다.
- 해제는 `POST /unlock` 하나다. 분을 고르면 그만큼 열고, 실제로 열려 있던 시간만 잔액에서 빠진다. `targets`로 일부만 열 수 있다.

## 로그인

패스키로만 로그인한다. 리눅스는 시스템 브라우저의 WebAuthn, 안드로이드는 Credential Manager를 쓴다. 세션은 30일짜리 베어러이고, 앱은 그것을 기기 보안 저장소(안드로이드 Keystore, 리눅스 Secret Service)에 넣는다. 서버가 401을 주면 저장된 세션을 버리고 로그인 카드를 띄운다. 새 패스키 등록은 이 앱에 없다 — 서버의 등록 페이지에서 한다.

## 런타임 업데이트

APK는 로더만 들고 있다. 실제 코드는 릴리스 채널에서 받은 런타임이고, 앱이 서명과 해시를 확인한 뒤 메모리로 매핑해 쓴다. 그래서 앱을 다시 깔지 않아도 코드가 바뀐다. 셸 서비스는 앱이 넘겨준 디스크립터의 바이트를 자기 쪽에서 다시 검증한 뒤 매핑한다.

## 빌드

Rust 1.95 이상과 Cargo가 필요하다. 리눅스는 추가로 Fontconfig 개발 파일, 브라우저 열기에 `xdg-utils`, 세션 저장에 Secret Service와 `secret-tool`, 알림에 `notify-send`가 필요하다.

```bash
cargo test --locked
cargo run --locked --bin outerlock
```

안드로이드는 NDK와 Android SDK가 필요하고, 릴리스 빌드는 `.github/workflows/release.yml`이 맡는다.

## 게이트

`main`에 올리기 전에 이 저장소의 게이트를 돌린다. 테스트, clippy, 그리고 안드로이드 타깃 컴파일까지 본다.

```bash
bash ci/pre-push.sh
```

안드로이드 타깃 검사는 NDK·JDK·플랫폼 jar가 없으면 실패로 끝난다. 건너뛰지 않는다.

## 화면 확인

실제 계정이나 잠금 상태를 건드리지 않는 화면 예시를 띄운다.

```bash
cargo run --locked --example ui-preview -- partial 470 760
```
