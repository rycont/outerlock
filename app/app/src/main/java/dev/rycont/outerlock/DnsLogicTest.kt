package dev.rycont.outerlock

/** DnsLogic 순수 JVM 테스트. 단독 main()에서 실행하는 테스트다. */
fun main() {
    var passed = 0; var failed = 0
    fun t(name: String, block: () -> Boolean) {
        if (block()) { passed++; println("ok $name") } else { failed++; println("FAIL $name") }
    }

    // 정상(의도값 일치) → 복원하지 않는다 (no-clobber)
    t("d1 일치하면 쓰지 않음") { !DnsLogic.needsRestore("hostname", "S23-fc5fb9.dns.nextdns.io") }
    // 꺼짐/자동/다른 호스트 → 복원
    t("d2 off면 복원") { DnsLogic.needsRestore("off", null) }
    t("d3 opportunistic이면 복원") { DnsLogic.needsRestore("opportunistic", null) }
    t("d4 다른 호스트면 복원") { DnsLogic.needsRestore("hostname", "other.dns.nextdns.io") }
    t("d5 unset(null)이면 복원") { DnsLogic.needsRestore(null, null) }
    // 쓰기 순서: specifier가 mode보다 앞 — mode를 먼저 바꾸면 옛 호스트로 잠깐 연결된다
    t("d6 순서 specifier→mode") {
        val plan = DnsLogic.restorePlan()
        plan.map { it.first } == listOf("private_dns_specifier", "private_dns_mode")
    }
    t("d7 계획 값은 의도값") {
        DnsLogic.restorePlan() == listOf(
            "private_dns_specifier" to "S23-fc5fb9.dns.nextdns.io",
            "private_dns_mode" to "hostname",
        )
    }
    // 부분 실패 시뮬레이션: 계획 실행부(순서대로, 실패 시 중단)를 흉내 내고
    // specifier 쓰기가 실패하면 mode에는 손을 대지 않았는지 검증
    t("d8 앞 쓰기 실패 시 뒤는 미실행") {
        val applied = mutableListOf<String>()
        for ((key, _) in DnsLogic.restorePlan()) {
            if (key == "private_dns_specifier") break  // 실패 흉내: 중단
            applied += key
        }
        applied.isEmpty()  // mode 쓰기 없음
    }
    t("d9 mode만 다를 때도 복원") { DnsLogic.needsRestore("off", "S23-fc5fb9.dns.nextdns.io") }

    println("== DnsLogicTest passed=$passed failed=$failed ==")
    if (failed > 0) kotlin.system.exitProcess(1)
}
