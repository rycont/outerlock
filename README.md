# outerlock

잠금과 해제는 서버가 결정하고, 기기는 그 결과를 읽어 집행합니다.

## 해제

해제 경로는 `POST /api/unlock` 하나입니다. 패스키로 로그인한 소유자만 쓸 수 있고, 차감 비율은 서버가 정합니다(사회적 상황 모드 1배, 그 외 2배). 시간은 요청한 만큼 먼저 차감하고 일찍 잠그면 남은 몫을 돌려줍니다. 기기 등록, 영수증, 적용 보고는 없습니다.

## 작업 안내

사용자의 명시적 지시 없이 절대로 임의로 브랜치를 만들지 않습니다. 기존 `main` 브랜치의 최신 커밋에서 이어서 작업하고, 다른 브랜치가 필요하면 먼저 사용자에게 확인합니다. 별도 작업 트리에서 빌드하더라도 검토된 `main`의 정확한 커밋을 사용합니다.

## 운영 소스

- `workers/main/`: D1 잠금 상태·원장, 패스키, 공개 `/locked`와 SSE `/locked/changes`, 업데이트 매니페스트.
- `workers/mail/`: 메일 수신과 내부 잠금 서비스 호출.
- `workers/nextdns/`: NextDNS 잠금 목록 동기화.
- `app/`: Android와 Linux 데스크톱 Compose 앱. 두 앱의 운영 잠금 경로는 `/locked`와 SSE를 사용합니다.
- 현재 잠금 정책과 구형 구현의 이력은 [POLICY.md](POLICY.md)를 참고하세요.
- `laptop/`: Flatpak과 별도로 연결하는 네트워크·브라우저·CLI 호스트 코드와 테스트.

운영 변경은 먼저 검토된 GitHub `main` 커밋으로 남깁니다. 빌드와 배포는 그 커밋에서 만든 별도 작업 트리에서 진행하고 커밋과 배포 버전을 함께 기록합니다. 이 소스 동기화는 기존 운영 배포나 공개 릴리스 파일을 변경하지 않습니다.

Worker별 `cloudflare.config.template.ts`를 참고해 로컬 `cloudflare.config.ts`를 작성합니다. 비밀값, 운영 리소스 ID, 메일 발신 허용 목록은 Git에 넣지 않습니다. 구성과 의존성 설치 뒤 디렉터리별로 `npm run build`를 실행합니다. `workers/main`의 `npm test`는 먼저 로컬 빌드 출력이 있어야 합니다. `workers/mail`의 `ALLOWED_FROM`, `MAIL_COMMAND_TO`, `MAIL_REPLY_FROM`은 배포 환경에 설정합니다. 수신·발신 주소가 없거나 올바르지 않으면 메일 Worker는 명령을 실행하거나 응답을 보내지 않습니다. 실제 배포 전에는 대상 Worker·구성·소스 커밋을 확인합니다.

## app
- 빌드: `cd app && ./build.sh` (JBR 21 필요). 서명 키스토어는 git에 없다: `app/outerlock.keystore`에 따로 두고 `OUTERLOCK_ANDROID_SIGNING_PASSWORD`를 빌드 환경에서 설정한다.
- 데스크톱: 네이티브 앱은 `:shared:run`, Flatpak은 [빌드 및 호스트 연결](flatpak/README.md)을 참고하세요. 네이티브 앱은 내장 네트워크 훅용 규칙을 발행합니다. Flatpak은 별도 systemd 폴러 없이 규칙을 발행하며, 호스트 차단 도구를 자동으로 설치하지 않습니다.

## 메일 해제

`unlock`에 절대 종료 시각 `until`(Unix ms), 엔티티 그룹 `groups`, 차감률 `rate`를 전달합니다. `groups`를 생략하면 전체(`["*"]`), `rate`를 생략하면 일반 개방은 1이고, 명시적인 `rate: 0`은 차감하지 않습니다. 기존 Play Store 전용 무료 정책은 유지합니다. 예전 `unlock` 메일의 `expectedRevision`도 그대로 처리하지만 새 요청에는 필수가 아닙니다.

기존 `set-access` 메일은 전환 호환용입니다. `set-access`의 빈 그룹 잠금은 부분 개방도 닫을 수 있지만 일반 `lock`은 전체 개방만 닫으므로, 이 차이를 보존하는 경로가 준비되기 전에는 호환 명령을 제거하지 않습니다.

## 메일 적립

`credit`에 양의 정수 초 `seconds`, 사유 `reason`, 적립 건의 고유 ID `operationId`를 전달합니다. 같은 적립을 재확인할 때는 동일한 ID와 내용을 사용합니다. 이미 적립한 ID에는 같은 내용이라도 다시 적립하지 않으며, 다른 내용을 보내면 거부합니다. 메일은 기존 허용 발신자와 수신자 검증을 통과해야 하며, 이 명령은 잠금 상태를 바꾸지 않습니다.

## Desktop installation

Use the [official Flatpak](https://flatpak.postica.app/outerlock.flatpakref). See [desktop setup and migration](flatpak/README.md) to move an existing tar installation. Android still uses the signed APK release channel.
