# outerlock

잠금과 해제는 서버가 결정하고, 기기는 그 결과를 읽어 집행합니다.

## 해제

해제 경로는 `POST /unlock` 하나입니다. 패스키로 로그인한 소유자만 쓸 수 있고, `until`(Unix ms)까지 열며 차감률 `rate`(선택, 기본 1/1)는 요청이 정합니다. 서버는 실제로 열려 있던 시간만 원장에 기록하므로, 일찍 닫으면 열지 않은 시간은 청구되지 않습니다. 여는 것은 사회적 상황 모드가 켜져 있을 때만 되고, 여는 비용이 잔액보다 크면 열지 않습니다. 기기 등록과 푸시 토큰만 받고, 기기의 적용 결과나 영수증은 받지 않습니다. 각 기기는 `GET /locked`를 읽어 스스로 집행합니다.

## 작업 안내

사용자의 명시적 지시 없이 절대로 임의로 브랜치를 만들지 않습니다. 기존 `main` 브랜치의 최신 커밋에서 이어서 작업하고, 다른 브랜치가 필요하면 먼저 사용자에게 확인합니다. 별도 작업 트리에서 빌드하더라도 검토된 `main`의 정확한 커밋을 사용합니다.

## 운영 소스

- `server/`: 잠금 상태와 원장, 패스키, 메일 명령, 크론(만료 재잠금, 정오 해제, 하루 10% 차감), NextDNS 동기화, FCM 푸시, 릴리스 매니페스트, MCP. HTTP 엔드포인트는 `server/src/endpoints/`에 하나씩 있고, 테이블 정의는 `server/src/schema.ts`가 유일한 소스입니다.
- `app/`: Android와 Linux 데스크톱 Compose 앱. 두 앱의 운영 잠금 경로는 `/locked`입니다.
- `laptop/`: Flatpak 호스트 훅(`outerlockexec.c` + `outerlocknet-bundled.c`)과 그 테스트. 브라우저 확장은 더 이상 여기 없다.
- `ci/`: 배포 구성과 클라이언트 빌드를 돕는 스크립트.
- 현재 잠금 정책은 [POLICY.md](POLICY.md), 컷오버와 배포 순서는 [docs/CUTOVER.md](docs/CUTOVER.md)에 있습니다.

운영 변경은 먼저 검토된 GitHub `main` 커밋으로 남깁니다. 빌드와 배포는 그 커밋에서 만든 별도 작업 트리에서 진행하고 커밋과 배포 버전을 함께 기록합니다.

서버 배포는 `server/scripts/deploy.sh`(`npm run deploy`) 하나입니다. `server/cloudflare.config.template.ts`를 바탕으로 `ci/worker-production-config.py`가 배포 환경에서 `cloudflare.config.ts`를 만들고, 마이그레이션을 적용한 뒤 워커를 배포합니다. 비밀값과 운영 리소스 ID, 메일 발신 허용 목록은 Git에 넣지 않습니다. 배포 토큰에는 Workers Scripts:Edit과 D1:Edit이 필요합니다.

## app
- 빌드: `cd app && ./build.sh` (JBR 21 필요). 서명 키스토어는 git에 없다: `app/outerlock.keystore`에 따로 두고 `OUTERLOCK_ANDROID_SIGNING_PASSWORD`를 빌드 환경에서 설정한다.
- 데스크톱: 네이티브 앱은 `:shared:run`, Flatpak은 [빌드 및 호스트 연결](flatpak/README.md)을 참고하세요. 네이티브 앱은 내장 네트워크 훅용 규칙을 발행합니다. Flatpak은 별도 systemd 폴러 없이 규칙을 발행하며, 호스트 차단 도구를 자동으로 설치하지 않습니다.

## 메일

메일은 같은 Worker의 email 핸들러가 처리하고, 본문의 JSON이 HTTP와 같은 이름의 절차를 부릅니다. 예: `{"command":"unlockSet","until":1767225600000}`, `{"command":"locked"}`, `{"command":"balanceAppend","deltaSeconds":600,"reason":"mission"}`. 없는 이름을 보내면 답장이 가능한 절차 목록을 알려줍니다.

절차 이름은 `server/src/endpoints/`의 파일 이름 그대로입니다: `locked`, `unlock`, `unlockSet`, `featureState`, `featureSet`, `featureClear`, `balanceView`, `balanceAppend`, `device`, `deviceRemove`. `unlockSet`은 HTTP의 `POST /unlock`과 같은 검사를 하므로 사회적 상황 모드와 잔액 조건이 똑같이 적용됩니다.

메일은 `ALLOWED_FROM` 발신자가 `MAIL_COMMAND_TO` 주소로 보낸 것만 처리하고, Cloudflare가 붙인 Authentication-Results가 `dmarc=pass`이며 Date가 5분 이내일 때만 절차를 실행합니다. 조건이 맞지 않으면 아무 것도 하지 않습니다.

## Desktop installation

Use the [official Flatpak](https://flatpak.postica.app/outerlock.flatpakref). See [desktop setup and migration](flatpak/README.md) to move an existing tar installation. Android still uses the signed APK release channel.
