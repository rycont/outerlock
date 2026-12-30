package dev.rycont.outerlock

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Typography
import androidx.compose.runtime.Composable
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import dev.rycont.outerlock.shared.resources.Res
import dev.rycont.outerlock.shared.resources.suit_bold
import dev.rycont.outerlock.shared.resources.suit_medium
import dev.rycont.outerlock.shared.resources.suit_regular
import dev.rycont.outerlock.shared.resources.suit_semibold
import org.jetbrains.compose.resources.Font

// SUIT (sun-typeface/SUIT v2.0.5, SIL OFL 1.1). 한글 위계의 기본 축.
val suitFamily: FontFamily
    @Composable get() = FontFamily(
        Font(Res.font.suit_regular, FontWeight.Normal),
        Font(Res.font.suit_medium, FontWeight.Medium),
        Font(Res.font.suit_semibold, FontWeight.SemiBold),
        Font(Res.font.suit_bold, FontWeight.Bold),
    )

private val base = Typography()
private fun s(t: TextStyle, f: FontFamily) = t.copy(fontFamily = f)

@Composable
fun suitTypography(): Typography {
    val f = suitFamily
    return Typography(
        displayLarge = s(base.displayLarge, f), displayMedium = s(base.displayMedium, f), displaySmall = s(base.displaySmall, f),
        headlineLarge = s(base.headlineLarge, f), headlineMedium = s(base.headlineMedium, f), headlineSmall = s(base.headlineSmall, f),
        titleLarge = s(base.titleLarge, f), titleMedium = s(base.titleMedium, f), titleSmall = s(base.titleSmall, f),
        bodyLarge = s(base.bodyLarge, f), bodyMedium = s(base.bodyMedium, f), bodySmall = s(base.bodySmall, f),
        labelLarge = s(base.labelLarge, f), labelMedium = s(base.labelMedium, f), labelSmall = s(base.labelSmall, f),
    )
}

@Composable
fun emphasizedHeadlineLarge() = MaterialTheme.typography.headlineLarge.copy(fontWeight = FontWeight.Bold)

@Composable
fun emphasizedDisplayMedium() = MaterialTheme.typography.displayMedium.copy(fontWeight = FontWeight.Bold)

@Composable
fun emphasizedTitleMedium() = MaterialTheme.typography.titleMedium.copy(fontWeight = FontWeight.Bold)
