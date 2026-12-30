package dev.rycont.outerlock

private class MemStore : UpdateDiag.Store {
    var c = ""; var s = ""
    override fun cur() = c; override fun putCur(v: String) { c = v }
    override fun stale() = s; override fun putStale(v: String) { s = v }
}
private fun ok(b: Boolean, m: String) { check(b) { "FAIL $m" } }

fun updateDiagSelfTest() {
    run { // stale A then current B
        val st = MemStore(); UpdateDiag.begin(st, "t0"); UpdateDiag.bind(st, 7, 1000L, "t1")
        UpdateDiag.begin(st, "t2"); UpdateDiag.bind(st, 8, 2000L, "t3")
        UpdateDiag.callback(st, 7, 1000L, 3, "aborted", null, UpdateDiag.Outcome.APPLIED, "t4")
        val d = UpdateDiag.display(st)
        ok(d.contains("세션 8/세대 2000 · 세션 생성"), "current B untouched: $d"); ok(d.contains("이전 세션 결과(현재 시도와 무관, 무시됨)") && d.contains("세션 7"), "stale labeled: $d")
        ok(!d.contains("최종 결과(적용됨)"), "stale not presented as final")
    }
    run { // same session, generation mismatch
        val st = MemStore(); UpdateDiag.bind(st.also { UpdateDiag.begin(it, "a") }, 8, 2000L, "b")
        UpdateDiag.callback(st, 8, 1999L, 1, "x", null, UpdateDiag.Outcome.APPLIED, "c"); ok(st.s.isNotBlank() && st.c.contains("세션 생성"), "gen mismatch is stale")
    }
    run { // pending inbox vs applied vs lost vs STALE outcome
        for ((o, label) in listOf(UpdateDiag.Outcome.PENDING_INBOX to "콜백 수신(적용 대기 · 인박스", UpdateDiag.Outcome.APPLIED to "최종 결과(적용됨)", UpdateDiag.Outcome.INBOX_LOST to "기록 실패 · 유실 가능")) {
            val st = MemStore(); UpdateDiag.begin(st, "a"); UpdateDiag.bind(st, 5, 50L, "b"); UpdateDiag.callback(st, 5, 50L, 2, "blocked", "com.x", o, "c")
            val d = UpdateDiag.display(st); ok(d.contains(label) && d.contains("코드 2 FAILURE_BLOCKED") && d.contains("관련 패키지 com.x"), "$o $d")
        }
        val st = MemStore(); UpdateDiag.begin(st, "a"); UpdateDiag.bind(st, 5, 50L, "b"); UpdateDiag.callback(st, 5, 50L, 1, "m", null, UpdateDiag.Outcome.STALE, "c")
        ok(st.c.contains("세션 생성") && st.s.contains("무시됨"), "STALE outcome goes to stale slot")
    }
    run { // new attempt clears previous diagnostic
        val st = MemStore(); UpdateDiag.begin(st, "a"); UpdateDiag.bind(st, 5, 50L, "b"); UpdateDiag.callback(st, 5, 50L, 3, "abort", null, UpdateDiag.Outcome.APPLIED, "c")
        UpdateDiag.begin(st, "d"); val d = UpdateDiag.display(st)
        ok(!d.contains("FAILURE_ABORTED") && d.contains("시작(세션 전)") && st.s.isBlank(), "prior failure not shown as new attempt: $d")
    }
    run { // commit-called exception is uncertain, not final failure; wrong session ignored
        val st = MemStore(); UpdateDiag.begin(st, "a"); UpdateDiag.bind(st, 5, 50L, "b")
        UpdateDiag.sessionException(st, 6, 50L, true, "IOException", "c"); ok(st.c.contains("세션 생성"), "other session exception ignored")
        UpdateDiag.sessionException(st, 5, 50L, true, "IOException", "c"); val d = UpdateDiag.display(st)
        ok(d.contains("commit 호출 후 예외 · 최종 결과 불명") && !d.contains("실패("), d)
        UpdateDiag.sessionException(st, 5, 50L, false, "IOException", "c"); ok(UpdateDiag.display(st).contains("설치 시작 안 됨"), "before commit")
    }
    run { // redaction
        val raw = "failed https://outerlock.rycont.workers.dev/releases/android/outerlock-v41.apk?token=abc123 Authorization: Bearer abcDEF1234567890abcdef1234567890 key=sk_live_1234567890abcdefghijklmnop &sig=ZZZ"
        val s = UpdateDiag.sanitize(raw)
        ok(!s.contains("abc123") && !s.contains("abcDEF") && !s.contains("sk_live") && !s.contains("workers.dev") && !s.contains("ZZZ"), s)
        ok(UpdateDiag.sanitize("x".repeat(500)).length <= 120 && UpdateDiag.sanitize("a\nb\u0000c") == "a b c", "bound+control")
        ok(UpdateDiag.sanitize("INSTALL_FAILED_VERSION_DOWNGRADE: package x") == "INSTALL_FAILED_VERSION_DOWNGRADE: package x", "plain reason kept")
        val st = MemStore(); UpdateDiag.begin(st, "a"); UpdateDiag.bind(st, 1, 1L, "b"); UpdateDiag.callback(st, 1, 1L, 1, raw, null, UpdateDiag.Outcome.APPLIED, "c")
        ok(!UpdateDiag.display(st).contains("abc123"), "display redacted")
        UpdateDiag.pre(st, "다운로드", "HTTP 500 https://h/p?token=SECRET99", "d"); ok(!st.c.contains("SECRET99"), "pre redacted")
    }
    run { // forced interleave: A reads current, B begins+binds, A writes -> B stays clean
        val inner = MemStore(); UpdateDiag.begin(inner, "a"); UpdateDiag.bind(inner, 7, 1000L, "b")
        val aIn = java.util.concurrent.CountDownLatch(1); val bDone = java.util.concurrent.atomic.AtomicBoolean(false)
        var first = true
        val st = object : UpdateDiag.Store {
            override fun cur(): String { val v = inner.c; if (first) { first = false; aIn.countDown(); val end = System.nanoTime() + 400_000_000L; while (!bDone.get() && System.nanoTime() < end) Thread.sleep(5) }; return v }
            override fun putCur(v: String) { inner.c = v }
            override fun stale() = inner.s; override fun putStale(v: String) { inner.s = v }
        }
        val a = Thread { UpdateDiag.callback(st, 7, 1000L, 3, "abort", null, UpdateDiag.Outcome.APPLIED, "tA") }
        val b = Thread { aIn.await(); UpdateDiag.begin(st, "tB"); UpdateDiag.bind(st, 8, 2000L, "tB2"); bDone.set(true) }
        a.start(); b.start(); a.join(); b.join()
        val d = UpdateDiag.display(inner)
        ok(d.contains("세션 8/세대 2000 · 세션 생성") && !d.contains("최종 결과(적용됨)"), "B stays clean after interleave: $d")
    }
    run { // allowlist: only known INSTALL_FAILED_* constants survive
        ok(UpdateDiag.sanitize("INSTALL_FAILED_VERSION_DOWNGRADE") == "INSTALL_FAILED_VERSION_DOWNGRADE", "known kept")
        ok(UpdateDiag.sanitize("SOME_LONG_UPPERCASE_SECRET_TOKEN_VALUE") == "[redacted]", "other long uppercase redacted")
        ok(!UpdateDiag.sanitize("v41 Bearer AAAABBBBCCCCDDDDEEEEFFFF").contains("AAAA"), "version/name sanitized")
    }
    run { // pending never asserts completed/failed
        val (t, b) = UpdateDiag.notifyText("v42", true, true, "코드 0")
        ok(!t.contains("완료") && !t.contains("실패") && !b.contains("갱신됐") && !b.contains("안 됐") && t.contains("수신"), "pending neutral: $t / $b")
        val (t2, b2) = UpdateDiag.notifyText("v42", false, true, "코드 3")
        ok(!t2.contains("실패") && !b2.contains("안 됐"), "pending failure neutral")
        ok(UpdateDiag.notifyText("v42", true, false, null).first == "업데이트 완료", "applied ok")
        ok(UpdateDiag.notifyText("v42", false, false, "코드 3").first == "업데이트 실패", "applied failed")
    }
    println("PASS all UpdateDiag cases")
}
