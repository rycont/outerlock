package dev.rycont.outerlock

/**
 * 신호판(/lock, /status) 본문 판정. 폰과 데스크톱이 같이 쓰는 순수 Kotlin 구현(플랫폼 JSON 라이브러리 없음).
 * 계약(전부 충족해야 값을 돌리고, 아니면 null=모름이며 열림으로 접지 않는다):
 *  - 본문 전체가 하나의 JSON 객체(앞뒤 공백만 허용, 후행 내용/두번째 값/잘림 거부)
 *  - 최상위 "locked"가 정확히 1회이고 소문자 리터럴 true/false (문자열/숫자/null/대문자 변형 거부)
 *  - 최상위 "revision"은 없거나 정확히 1회의 0 이상 정수 (<= 2^53-1). 문자열/비정수/음수/중복은 전체 거부.
 *    없으면 revision=null(세대 모름).
 *  - 그 밖의 키 값은 문법만 맞으면 건너뛴다(중첩 허용).
 * 주석, 작은따옴표, 무따옴표 키/값, 후행 쉼표는 문법 오류로 거부한다.
 */
data class SignalParsed(val locked: Boolean, val revision: Long?)

object SignalParse {
    fun parse(body: String): SignalParsed? = try { Reader(body).run() } catch (e: Bad) { null }

    private class Bad : Exception()

    private class Reader(val s: String) {
        var p = 0
        fun bad(): Nothing = throw Bad()
        fun ws() { while (p < s.length && (s[p] == ' ' || s[p] == '\t' || s[p] == '\n' || s[p] == '\r')) p++ }
        fun run(): SignalParsed? {
            ws()
            if (p >= s.length || s[p] != '{') bad()
            p++
            var locked: Boolean? = null; var seenLocked = false
            var revision: Long? = null; var seenRev = false
            ws()
            if (p < s.length && s[p] == '}') p++ else {
                while (true) {
                    ws()
                    val key = string()
                    ws(); if (p >= s.length || s[p] != ':') bad(); p++; ws()
                    when (key) {
                        "locked" -> {
                            if (seenLocked) bad(); seenLocked = true
                            locked = when {
                                s.startsWith("true", p) -> { p += 4; true }
                                s.startsWith("false", p) -> { p += 5; false }
                                else -> bad()
                            }
                            endOfLiteral()
                        }
                        "revision" -> {
                            if (seenRev) bad(); seenRev = true
                            revision = integer()
                        }
                        else -> value(0)
                    }
                    ws()
                    if (p >= s.length) bad()
                    if (s[p] == ',') { p++; continue }
                    if (s[p] == '}') { p++; break }
                    bad()
                }
            }
            ws()
            if (p != s.length) bad()
            return locked?.let { SignalParsed(it, revision) }
        }
        fun endOfLiteral() { if (p < s.length && (s[p].isLetterOrDigit() || s[p] == '_')) bad() }
        fun string(): String {
            if (p >= s.length || s[p] != '"') bad()
            p++
            val b = StringBuilder()
            while (true) {
                if (p >= s.length) bad()
                val c = s[p++]
                when {
                    c == '"' -> return b.toString()
                    c < ' ' -> bad()
                    c == '\\' -> {
                        if (p >= s.length) bad()
                        when (val e = s[p++]) {
                            '"', '\\', '/' -> b.append(e)
                            'b' -> b.append('\b'); 'f' -> b.append('\u000c'); 'n' -> b.append('\n')
                            'r' -> b.append('\r'); 't' -> b.append('\t')
                            'u' -> {
                                if (p + 4 > s.length) bad()
                                val h = s.substring(p, p + 4)
                                if (!h.all { it in '0'..'9' || it in 'a'..'f' || it in 'A'..'F' }) bad()
                                b.append(h.toInt(16).toChar()); p += 4
                            }
                            else -> bad()
                        }
                    }
                    else -> b.append(c)
                }
            }
        }
        /** JSON 숫자 문법을 검사하고 정수 값만 Long으로(0 이상, 2^53-1 이하). 그 외는 거부. */
        fun integer(): Long {
            val start = p
            if (p < s.length && s[p] == '-') p++
            if (p >= s.length) bad()
            if (s[p] == '0') p++ else if (s[p] in '1'..'9') { while (p < s.length && s[p] in '0'..'9') p++ } else bad()
            if (p < s.length && (s[p] == '.' || s[p] == 'e' || s[p] == 'E')) bad() // 비정수/지수 표기는 모호 → 거부
            endOfLiteral()
            val t = s.substring(start, p)
            val v = t.toLongOrNull() ?: bad()
            if (v < 0 || v > 9_007_199_254_740_991L) bad()
            return v
        }
        fun number() {
            if (p < s.length && s[p] == '-') p++
            if (p >= s.length) bad()
            if (s[p] == '0') p++ else if (s[p] in '1'..'9') { while (p < s.length && s[p] in '0'..'9') p++ } else bad()
            if (p < s.length && s[p] == '.') { p++; if (p >= s.length || s[p] !in '0'..'9') bad(); while (p < s.length && s[p] in '0'..'9') p++ }
            if (p < s.length && (s[p] == 'e' || s[p] == 'E')) {
                p++; if (p < s.length && (s[p] == '+' || s[p] == '-')) p++
                if (p >= s.length || s[p] !in '0'..'9') bad(); while (p < s.length && s[p] in '0'..'9') p++
            }
            endOfLiteral()
        }
        fun value(depth: Int) {
            if (depth > 32 || p >= s.length) bad()
            when (s[p]) {
                '"' -> string()
                '{' -> {
                    p++; ws()
                    if (p < s.length && s[p] == '}') { p++; return }
                    while (true) {
                        ws(); string(); ws(); if (p >= s.length || s[p] != ':') bad(); p++; ws(); value(depth + 1); ws()
                        if (p >= s.length) bad()
                        if (s[p] == ',') { p++; continue }
                        if (s[p] == '}') { p++; return }
                        bad()
                    }
                }
                '[' -> {
                    p++; ws()
                    if (p < s.length && s[p] == ']') { p++; return }
                    while (true) {
                        ws(); value(depth + 1); ws()
                        if (p >= s.length) bad()
                        if (s[p] == ',') { p++; continue }
                        if (s[p] == ']') { p++; return }
                        bad()
                    }
                }
                't' -> { if (!s.startsWith("true", p)) bad(); p += 4; endOfLiteral() }
                'f' -> { if (!s.startsWith("false", p)) bad(); p += 5; endOfLiteral() }
                'n' -> { if (!s.startsWith("null", p)) bad(); p += 4; endOfLiteral() }
                else -> number()
            }
        }
    }
}
