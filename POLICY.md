# Outerlock 운영 정책과 소스

서버가 잠금 상태를 결정하고 기기는 결과를 읽어 집행합니다. 운영 서버는 `server/`의 Worker 하나이고, HTTP·메일·크론·NextDNS·푸시·릴리스·MCP를 그 안에서 모두 처리합니다.

## 서버

- [server/](server/): 잠금 상태와 원장, 패스키, 메일 명령, 크론, NextDNS 동기화, FCM 푸시, 릴리스 매니페스트, MCP.
- HTTP 엔드포인트는 `server/src/endpoints/`에 하나씩 있습니다: `GET /locked`, `GET`·`POST /unlock`, `GET`·`PUT`·`DELETE /feature-state`, `GET`·`POST /balance`, `POST`·`DELETE /device`. 그 밖에 `/auth/passkeys/*`(로그인·등록·로그아웃), `/.well-known/assetlinks.json`, `/mcp`, `/releases/*`가 있습니다.
- D1 바인딩 이름은 `DB`입니다. 데이터베이스 이름은 `outerlock-authority`이고, 그 안의 데이터는 컷오버 이후에도 이어집니다.
- 테이블 정의는 `server/src/schema.ts`가 유일한 소스입니다. `server/migrations/0000_schema.sql`은 그것에서 생성하고 손으로 쓰지 않으며, `npm run check`가 스키마와 SQL이 어긋나면 실패합니다.
- 잠금 판정과 차감은 `server/src/state.ts`, 세션 검사는 `server/src/auth.ts`에 있습니다.
- 배포는 `server/scripts/deploy.sh`(`npm run deploy`) 하나입니다. 마이그레이션을 먼저 적용하고 워커를 배포합니다. 컷오버 순서와 바인딩 목록은 [docs/CUTOVER.md](docs/CUTOVER.md)를 참고하세요.

## 메일과 크론

- 메일은 같은 Worker의 email 핸들러가 처리하고, HTTP와 같은 이름의 절차를 실행합니다(`{"command":"unlockSet","until":...}`). 허용 발신자는 `ALLOWED_FROM`, 명령을 받는 주소는 `MAIL_COMMAND_TO`입니다.
- 크론은 만료 재잠금(매분), 정오 해제(12:00 KST), 하루 10% 차감(00:00 KST)입니다.
- NextDNS는 `kind = dns` 엔티티를 프로필과 동기화합니다. 잠금이 그 도메인을 덮는 동안만 해제됩니다.

## 잠금과 해제

- 해제는 `POST /unlock`의 `until`(Unix ms)과 `rate`(선택, 기본 1/1)입니다. 요금은 요청한 쪽이 정하고, 서버는 실제로 열려 있던 시간만 원장에 기록합니다. `until`이 지금이거나 그 이전이면 여는 대신 닫습니다.
- 여는 것은 사회적 상황 모드가 켜져 있을 때만 됩니다. 닫는 것은 모드와 무관합니다.
- 여는 비용이 잔액보다 크면 열지 않습니다.
- 기기 등록과 푸시 토큰만 받고, 기기의 적용 결과나 영수증은 받지 않습니다. 각 기기는 `GET /locked`를 읽어 스스로 집행합니다.

데스크톱 네트워크 규칙은 Outerlock 자체 네트워크 훅과 브라우저 확장이 집행합니다. 데스크톱 앱은 자체 규칙 파일을 발행하며 외부 Pluck 명령을 찾거나 실행하지 않습니다.

## 구성과 배포

`server/cloudflare.config.template.ts`가 배포 구성의 템플릿입니다. 운영 리소스 ID와 비밀값은 Git에 넣지 않고, 배포 환경에서 `tooling/worker-production-config.py`로 `cloudflare.config.ts`를 만듭니다. 배포 토큰에는 Workers Scripts:Edit과 D1:Edit이 필요합니다.

구형 단일 KV/Relay Worker와 매니페스트 스테이징 Worker, 두 구현을 설명하던 정책 문서는 [삭제 전 Git 커밋](https://github.com/rycont/outerlock/commit/1c9aefae0b3d7d28f3c37d8df6cabd0c3c93ac39)에 남아 있습니다. 그 문서의 경로, 저장 구조, 배포 단계는 현재 운영 지침이 아닙니다.

## 엔티티와 브라우저 정규식

엔티티는 `(name, kind, groups)`뿐입니다. `kind`는 `android`, `dns`, `cli`, `network` 중 하나이고, 차감률은 엔티티에 두지 않습니다.

브라우저 정규식은 `kind = network`이면서 이름이 `^`/`$`로 전체 URL에 고정된 패턴인 엔티티입니다. 이 모양을 지원하는 Zen/Firefox 확장이 읽고, 구형 확장·네이티브 훅·NextDNS 규칙은 바뀌지 않습니다. 패턴은 `^`/`$`로 전체 URL에 고정하고 `http`, `https`, `https?`로 시작합니다. 대소문자를 구분하고, 리터럴·이스케이프된 기호·`.`·최대 하나의 `.*`를 지원합니다. 그룹, 대안, 다른 반복 수식자, 플래그는 지원하지 않습니다. 확장 쪽 한도는 패턴당 192자, 전체 64개입니다. 정규화한 요청 URL을 비교하며 쿼리는 포함하고 프래그먼트는 제외합니다.

서버는 이 패턴을 검증하지 않고 저장한 그대로 `GET /locked`에 내보냅니다. 한도를 넘는 행을 넣으면 확장에 그대로 도착하므로, 엔티티를 쓰는 쪽이 위 형식을 지켜야 합니다.

예시(정확히 루트만 막고 하위 경로는 열어 두려면, 같은 호스트를 통째로 막는 규칙이 없어야 합니다):

```json
{"name":"^https://github\\.com/$","kind":"network"}
```

`groups`는 엔티티에 붙는 라벨 배열이고, 차단 동작은 `kind`가 결정합니다. 라벨이 무엇을 하는지 바꾸지 않습니다. 지금은 모든 엔티티의 `groups`가 비어 있습니다.

`GET /locked`는 열린 세션이 덮지 않는 엔티티를 `{name, kind, groups}`로 돌려줍니다. 아무것도 열려 있지 않으면 카탈로그 전체입니다.
