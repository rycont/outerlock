# outerlock

자물쇠가 밖에 있는 도어락이다. 아침에만 쓰는 물건이 아니라 공부할 때도 쓴다.

폰과 노트북의 잠금을 서버 하나가 정하고, 기기는 그 결정을 읽어 스스로 집행한다.
잠금을 풀려면 남은 시간 잔액을 쓴다.

```bash
$ curl -s https://outerlock.example.com/locked \
  -H "x-outerlock-device: $OUTERLOCK_DEVICE_SECRET"
[{"name":"com.example.app","kind":"dns","groups":[]}, …]
```

여는 것도 한 줄이다. 패스키로 로그인한 소유자만 부를 수 있다.

```bash
$ curl -s -X POST https://outerlock.example.com/unlock \
  -H "Authorization: Bearer <session>" -d '{"until": 1767225600000}'
```

읽기에는 기기 비밀이 필요하다. 목록은 쓰는 앱과 사이트 그 자체라서, 주소를 아는
사람에게 열어 두지 않는다.

집행은 기기 안에서 끝난다. 안드로이드는 Shizuku 셸 서비스로 앱을 서스펜드하고,
리눅스는 preload 훅으로 실행을 막는다. 서버는 무엇을 잠글지만 정하고, 기기의 적용
결과나 영수증은 받지 않는다. 각 기기가 `/locked`를 읽어 알아서 맞춘다.

## 구조

| 경로 | 무엇 |
| --- | --- |
| `app/` | Slint + Rust 클라이언트. 안드로이드 앱과 데스크톱 앱이 같은 코드를 쓴다 |
| `server/` | Cloudflare Worker 하나. HTTP·메일·크론·푸시·릴리스·MCP를 여기서 다 한다 |
| `linux/` | 리눅스 배포물. Flatpak 패키징, 호스트 preload 훅, 데스크톱 확장 |
| `tooling/` | 빌드·서명·릴리스 스크립트 |
| `docs/` | 컷오버와 운영 순서 |
| `POLICY.md` | 무엇을 왜 이렇게 정했는지 |

## 쓰는 법

`GET /locked`는 지금 잠겨야 하는 목록이다. 기기 비밀(`POST /device`가 발급하는
`secret`, 헤더 `x-outerlock-device`)이나 소유자 세션을 요구한다.

여는 길은 `POST /unlock` 하나다. 패스키로 로그인한 소유자만 쓸 수 있다.

```json
{"until": 1767225600000, "rate": 1, "targets": ["com.android.chrome"]}
```

- `until`(Unix ms)까지 연다. 서버는 실제로 열려 있던 시간만 원장에 적으므로 일찍 닫으면 안 쓴 시간은 청구되지 않는다.
- `rate`는 차감 배율 하나다(실수). 생략하면 1. 닫을 때 `floor(열려 있던 초 × rate)`를 적는다. 2배나 무료가 무엇을 뜻하는지는 클라이언트가 정하고, 서버는 어떤 유한한 0 이상의 실수든 받는다. 잔액 검사도 하지 않으므로 정산 결과가 마이너스면 그대로 기록된다.
- `targets`는 그룹 이름이다. 모든 항목이 자기 이름의 그룹을 가지므로 항목 하나를 여는 것도 그룹 이름으로 한다. 서버가 그룹을 펼쳐 그 그룹의 항목들을 연다. 주지 않으면 전부 연다.
- 서버는 사회적상황모드를 읽지 않는다. 모드는 앱이 켜짐/꺼짐을 보고 화면을 고르는 상태다.

## MCP

`/mcp`는 같은 11개 프로시저를 MCP 도구로 노출한다. 외부 MCP 클라이언트는 OAuth 2.1로 붙는다.

- `/.well-known/oauth-authorization-server`, `/.well-known/oauth-protected-resource`
- `POST /register` — DCR(RFC 7591). `redirect_uris`는 https(또는 localhost)만 받는다. 공개 클라이언트라 `token_endpoint_auth_method`는 `none`.
- `GET /authorize` — 소유자 승인 화면. 세션이 없으면 `/auth/passkeys?return=...`로 패스키 로그인을 안내하고, 로그인하면 그 화면으로 돌아온다. `POST /authorize`에 `decision=allow`면 `code`를 붙여 `redirect_uri`로 303.
- `POST /token` — `authorization_code` + PKCE S256, 또는 회전하는 `refresh_token`. 액세스 토큰 1시간, 리프레시 30일.
- `/mcp`와 소유자 REST 경로는 `Authorization: Bearer <액세스 토큰>`을 패스키 세션과 똑같이 소유자로 인정한다. 기존 패스키 세션(Bearer/쿠키)도 그대로 동작한다.
- 자격 증명 없는 `/mcp` 요청은 401과 함께 `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp", scope="owner"`를 돌려준다. 클라이언트는 이 값으로 OAuth를 시작한다.
- 도구의 입력 스키마는 oRPC MCP 어댑터(`@orpc/mcp`)가 `@orpc/valibot` 변환기로 valibot 스키마를 JSON Schema로 바꿔 노출한다. 필드마다 설명이 붙는다.

절차 이름은 `server/src/endpoints/`의 파일 이름 그대로다. `locked`, `unlock`,
`unlockSet`, `featureState`, `featureSet`, `featureClear`, `balanceView`,
`balanceAppend`, `device`, `deviceRemove`, `catalog`.

## 메일

같은 Worker의 email 핸들러가 본문의 JSON을 HTTP와 같은 절차로 넘긴다.

```json
{"command": "unlockSet", "until": 1767225600000}
{"command": "balanceAppend", "deltaSeconds": 600, "reason": "mission"}
```

`ALLOWED_FROM`이 `MAIL_COMMAND_TO`로 보낸 것만, Cloudflare가 붙인
Authentication-Results가 `dmarc=pass`이고 Date가 5분 이내일 때만 실행한다.
조건이 안 맞으면 아무 것도 하지 않는다.

## 설치

안드로이드는 서명된 APK를 릴리스 채널에서 받는다. 코드는 런타임으로 따로
업데이트되므로 앱을 다시 깔지 않아도 바뀐다. 잠금 집행에는 Shizuku가 필요하다.

리눅스는 Flatpak으로 깐다.

```bash
flatpak install --system https://flatpak.postica.app/outerlock.flatpakref
```

호스트 훅과 기존 설치 이전은 [linux/flatpak/README.md](linux/flatpak/README.md)에 있다.

## 서버

`server/`는 Worker 하나다. 상태는 D1, 릴리스는 R2에 둔다.

```bash
cd server
npm ci
npm test
npm run deploy
```

`server/cloudflare.config.template.ts`로 `tooling/worker-production-config.py`가
배포 환경에서 설정을 만들고, 마이그레이션을 적용한 뒤 워커를 올린다. 비밀값과
운영 리소스 ID는 Git에 넣지 않는다. 필요한 값은 [docs/CUTOVER.md](docs/CUTOVER.md)에 있다.

## 릴리스

`main`에 푸시하면 `.github/workflows/release.yml`이 테스트·빌드·서명·게시를 맡는다.
런타임만 바뀐 커밋은 런타임 슬롯만, 앱이 바뀐 커밋은 APK까지 함께 낸다. 게시는
`publish` 입력과 `outerlock-production` 환경 게이트를 따로 통과해야 한다.

리눅스 배포물은 `.github/workflows/flatpak.yml`이 따로 만든다.

## 작업 안내

사용자의 명시적 지시 없이 브랜치를 만들지 않는다. 검토된 `main`의 최신 커밋에서
이어서 작업하고, 다른 브랜치가 필요하면 먼저 확인한다. 운영 변경은 검토된 `main`
커밋으로 남기고, 배포는 그 커밋에서 시작한다.
