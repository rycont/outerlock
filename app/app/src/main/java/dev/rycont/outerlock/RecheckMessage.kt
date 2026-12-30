package dev.rycont.outerlock

/** Presentation boundary: do not send backend details or package names to the toast. */
internal object RecheckMessage {
    fun actionableRefusals(refused: List<String>, confirmedAbsent: Set<String>): List<String> =
        refused.distinct().filterNot(confirmedAbsent::contains)

    fun format(locked: Boolean?, gate: String, focus: String, dns: String): String {
        if (locked == null) return "서버 상태를 확인하지 못했어요. 다시 시도해 주세요."
        val action = if (locked) "차단" else "차단 해제"
        val details = listOf(gate, focus)
        if (details.any { "Shizuku 꺼짐" in it }) return "Shizuku가 꺼져 있어요. Shizuku 앱에서 다시 시작해 주세요."
        if (details.any { "Shizuku 권한" in it }) return "Shizuku 권한을 확인해 주세요."
        if (focus != (if (locked) "잠김" else "열림") ||
            !(gate == "Curbox 목록 확인" || gate.startsWith("Curbox 목록 확인 ·"))) return "Curbox에서 ${action} 상태를 확인하지 못했어요. Curbox 설정을 확인해 주세요."
        if (gate.contains("스토어") && listOf("실패", "거부", "모호").any { it in gate })
            return "Play 스토어 상태를 확인하지 못했어요. 다시 시도해 주세요."
        if (listOf("실패", "거부", "중단", "보류", "미일치", "pending", "unconfirmed").any { it in gate })
            return "일부 앱의 ${action}을 확인하지 못했어요. 다시 시도해 주세요."
        if (dns.isNotBlank() && !dns.startsWith("DNS 복원:")) return "웹 차단을 확인하지 못했어요. Private DNS 설정을 확인해 주세요."
        return if (locked) "폰 차단을 확인했어요." else "폰 차단이 해제됐어요."
    }
}
