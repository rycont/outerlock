package dev.rycont.outerlock

/** 트레이 아이콘 원본 이미지: 패널에서 16px 이하로도 렌더될 수 있어 글자 대신 자물쇠 실루엣을 그린다.
 *  잠김=빨강 바탕 자물쇠, 열림=초록 바탕 열린 새클, 미확인=회색 "?".
 *  AWT Tray(Painter)와 SNI(IconPixmap) 두 경로가 같은 그림을 쓴다. 에셋 없이 프로그램 생성. */
fun drawTrayIconImage(icon: TrayNotifier.Icon, size: Int = 22): java.awt.image.BufferedImage {
    val image = java.awt.image.BufferedImage(size, size, java.awt.image.BufferedImage.TYPE_INT_ARGB)
    val g = image.createGraphics()
    g.setRenderingHint(
        java.awt.RenderingHints.KEY_ANTIALIASING,
        java.awt.RenderingHints.VALUE_ANTIALIAS_ON,
    )
    // 좌표는 22px 기준으로 고정하고 큰 크기 요청(SNI)에는 벡터 스케일로 대응한다.
    val factor = size / 22.0
    if (factor != 1.0) g.scale(factor, factor)
    val base = 22
    g.color = when (icon) {
        TrayNotifier.Icon.LOCKED -> java.awt.Color(0xD3, 0x2F, 0x2F)
        TrayNotifier.Icon.UNLOCKED -> java.awt.Color(0x2E, 0x7D, 0x32)
        TrayNotifier.Icon.UNKNOWN -> java.awt.Color(0x9E, 0x9E, 0x9E)
    }
    g.fillOval(1, 1, base - 2, base - 2)
    g.color = java.awt.Color.WHITE
    if (icon == TrayNotifier.Icon.UNKNOWN) {
        val baseFont = java.awt.GraphicsEnvironment.getLocalGraphicsEnvironment().allFonts
            .firstOrNull { it.canDisplay('?') } ?: g.font
        g.font = baseFont.deriveFont(java.awt.Font.BOLD, 13f)
        val fm = g.fontMetrics
        g.drawString("?", (base - fm.stringWidth("?")) / 2, (base + fm.ascent - fm.descent) / 2)
    } else {
        g.stroke = java.awt.BasicStroke(2.2f, java.awt.BasicStroke.CAP_ROUND, java.awt.BasicStroke.JOIN_ROUND)
        // 새클: 잠김은 몸통과 맞닿은 반원, 열림은 오른쪽이 들려 몸통에서 떨어진 열린 호.
        if (icon == TrayNotifier.Icon.LOCKED) {
            g.drawArc(7, 4, 8, 9, 0, 180)
        } else {
            g.drawArc(10, 2, 8, 9, 55, 180)
        }
        // 몸통
        g.fillRoundRect(6, 10, 10, 9, 3, 3)
        // 열쇠 구멍은 배경색으로 찍어 작은 크기에서도 몸통 형태가 읽히게 한다.
        g.color = when (icon) {
            TrayNotifier.Icon.LOCKED -> java.awt.Color(0xD3, 0x2F, 0x2F)
            else -> java.awt.Color(0x2E, 0x7D, 0x32)
        }
        g.fillOval(10, 13, 2, 2)
    }
    g.dispose()
    return image
}
