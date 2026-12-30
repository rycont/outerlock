# Outerlock 운영 정책과 소스

서버가 잠금 상태를 결정하고 기기는 결과를 읽어 집행합니다. 운영 Worker의 배포 소스는 `workers/` 아래에 있습니다.

- [메인 Worker](workers/main/): D1 잠금 상태와 원장, `GET /locked`, `GET /locked/changes`. 잠금 상태 변경 계약은 [D1 쓰기 코드](workers/main/d1-authority/authority.mjs), D1 스키마는 [schema.sql](workers/main/d1-authority/schema.sql)을 참고하세요.
- [메일 Worker](workers/mail/): 허용 발신자의 메일을 처리하고 메인 Worker의 내부 서비스로 보냅니다.
- [NextDNS Worker](workers/nextdns/): NextDNS 잠금 목록과 상태를 동기화합니다.

데스크톱 네트워크 규칙은 Outerlock 자체 네트워크 훅과 브라우저 확장이 집행합니다. 데스크톱 앱은 자체 규칙 파일을 발행하며 외부 Pluck 명령을 찾거나 실행하지 않습니다. 서버는 잠금 상태와 unlock만 알고 기기를 등록하거나 기기의 적용 결과를 받지 않습니다. 각 기기는 `/locked`를 읽어 스스로 적용합니다.

각 Worker의 추적된 `cloudflare.config.template.ts`는 로컬 배포 구성을 작성할 때 쓰는 템플릿입니다. 운영 설정과 비밀값은 Git에 추가하지 않습니다. 실제 빌드와 배포 절차는 [README.md](README.md)를 참고하세요.

구형 단일 KV/Relay Worker와 매니페스트 스테이징 Worker, 두 구현을 설명하던 정책 문서는 [삭제 전 Git 커밋](https://github.com/rycont/outerlock/commit/1c9aefae0b3d7d28f3c37d8df6cabd0c3c93ac39)에 남아 있습니다. 그 문서의 경로, 저장 구조, 배포 단계는 현재 운영 지침이 아닙니다.

## 브라우저 정규식 규칙

카탈로그의 DNS 엔티티에 `urlRegex` 문자열 배열을 둘 수 있습니다. 이 값만으로는 DNS나 네이티브 훅에 새 차단이 생기지 않습니다. 예시(기존 차단에 추가하는 대신 정확히 루트만 차단하려면 같은 엔티티에 호스트 전체를 막는 별도 규칙이 없어야 합니다):

```json
{"id":"dns:github.com","kind":"dns","urlRegex":["^https://github\\.com/$"]}
```

`/locked`에서는 해당 패턴을 `Network`의 `url-regex` 그룹으로 내보냅니다. 지원하는 Zen/Firefox 확장만 읽습니다. 구형 확장, 네이티브 훅, NextDNS의 기존 규칙은 바뀌지 않습니다. 패턴은 `^`/`$`로 전체 URL에 고정하고 `http`, `https`, `https?`로 시작합니다. 대소문자를 구분하고, 리터럴·이스케이프된 기호·`.`·최대 하나의 `.*`를 지원합니다. 그룹, 대안, 다른 반복 수식자, 플래그는 지원하지 않습니다. 패턴은 최대 192자, 카탈로그 전체에서 최대 64개입니다. 정규화한 요청 URL을 비교하며 쿼리는 포함하고 프래그먼트는 제외합니다.
