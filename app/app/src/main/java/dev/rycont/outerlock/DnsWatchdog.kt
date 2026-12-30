package dev.rycont.outerlock

import android.content.Context
import android.provider.Settings

/**
 * Private DNS 감시견 (11/24 원지시: "틱마다 검사해서 Private DNS가 바뀌거나 꺼졌으면 복원").
 * 매 틱 의도값(NextDNS hostname)과 다르면 되돌린다. 일치하면 아무것도 쓰지 않는다("").
 * 쓰기 권한은 WRITE_SECURE_SETTINGS — 매니페스트 선언 + adb pm grant가 필요하고,
 * 없으면 SecurityException이 결과 문자열로 드러나고 다음 틱이 다시 시도한다.
 */
object DnsWatchdog {
    fun enforce(context: Context): String {
        val r = context.contentResolver
        val mode = runCatching { Settings.Global.getString(r, "private_dns_mode") }.getOrNull()
        val spec = runCatching { Settings.Global.getString(r, "private_dns_specifier") }.getOrNull()
        if (!DnsLogic.needsRestore(mode, spec)) return ""
        return runCatching {
            // 순서 고정(specifier → mode): 앞 쓰기가 실패하면 중단 — mode는 마지막이라
            // 부분 실패가 의도와 다른 활성 조합을 남기지 않는다.
            for ((key, value) in DnsLogic.restorePlan()) {
                check(Settings.Global.putString(r, key, value)) { "$key 쓰기 거부" }
            }
        }.fold(
            onSuccess = { "DNS 복원: $mode/$spec → ${DnsLogic.WANT_MODE}/${DnsLogic.WANT_SPECIFIER}" },
            onFailure = { "DNS 복원 실패: ${it.message}" },
        )
    }
}
