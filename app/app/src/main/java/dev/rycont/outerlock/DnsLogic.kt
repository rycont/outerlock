package dev.rycont.outerlock

/**
 * Private DNS 감시의 순수 판단부. 안드로이드 의존이 없어 JVM 단독으로 검증한다.
 * 의도값 출처: 2026-11-24 실기 settings 읽기(private_dns_mode=hostname,
 * private_dns_specifier=S23-fc5fb9.dns.nextdns.io) — 그의 NextDNS 기기 엔드포인트.
 */
object DnsLogic {
    const val WANT_MODE = "hostname"
    const val WANT_SPECIFIER = "S23-fc5fb9.dns.nextdns.io"

    /** 의도와 다르면 복원 대상. 설정이 비어 있으면(null) 꺼진 것이므로 복원 대상이다. */
    fun needsRestore(mode: String?, specifier: String?): Boolean =
        mode != WANT_MODE || specifier != WANT_SPECIFIER

    /**
     * 복원 쓰기 순서: specifier를 먼저, mode를 나중에.
     * mode를 먼저 hostname으로 바꾸면 옛(잘못된) specifier로 잠깐 연결될 수 있다.
     * 실행부 계약: 앞 쓰기가 실패하면 뒤는 실행하지 않는다 — mode가 마지막이라
     * 부분 실패가 "의도와 다른 활성 DNS 조합"을 남기지 않는다.
     */
    fun restorePlan(): List<Pair<String, String>> =
        listOf("private_dns_specifier" to WANT_SPECIFIER, "private_dns_mode" to WANT_MODE)
}
