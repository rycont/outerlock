package dev.rycont.outerlock

import androidx.compose.animation.animateColorAsState
import androidx.compose.foundation.background
import androidx.compose.foundation.text.TextAutoSize
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.TextField
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
fun MainScreen(
    state: OuterlockState,
    actions: OuterlockActions,
    settingsControls: @Composable () -> Unit = {},
) {
    val scheme = MaterialTheme.colorScheme
    val serverState = state.serverState
    var showLedger by remember { mutableStateOf(false) }
    var menu by remember { mutableStateOf(false) }
    val dark = scheme.background.luminance() < 0.5f
    val accent by animateColorAsState(
        when (serverState) {
            "locked" -> if (dark) Color(0xFFF1A9BE) else Color(0xFF862544)
            "unlocked" -> if (dark) Color(0xFFD5E9AB) else Color(0xFF435C1D)
            else -> scheme.onSurface
        },
        label = "lock accent",
    )
    val timerSurface by animateColorAsState(
        when (serverState) {
            "locked" -> if (dark) Color(0xFF322329) else Color(0xFFF4E5EA)
            "unlocked" -> if (dark) Color(0xFF293322) else Color(0xFFECF2E2)
            else -> scheme.surfaceContainer
        },
        label = "lock surface",
    )

    BoxWithConstraints(
        Modifier.fillMaxSize().background(scheme.background)
            .statusBarsPadding().navigationBarsPadding().imePadding(),
    ) {
        val keyboardOpen = WindowInsets.ime.getBottom(LocalDensity.current) > 0
        val horizontalInset = if (maxWidth < 360.dp) 12.dp else 24.dp
        val verticalInset = if (maxHeight < 380.dp) 8.dp else 20.dp
        val timerStyle = emphasizedDisplayMedium().copy(
            fontSize = if (maxWidth < 300.dp) 34.sp else if (maxHeight < 380.dp) 42.sp else 54.sp,
            fontFeatureSettings = "tnum",
        )
        Column(
            Modifier.fillMaxSize().padding(horizontal = horizontalInset, vertical = verticalInset),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            BoxWithConstraints(Modifier.weight(1f).fillMaxWidth(), contentAlignment = Alignment.TopCenter) {
                val viewportHeight = maxHeight
                Column(
                    Modifier.widthIn(max = 520.dp).fillMaxWidth().verticalScroll(rememberScrollState())
                        .heightIn(min = viewportHeight).padding(vertical = verticalInset),
                    verticalArrangement = Arrangement.spacedBy(12.dp, Alignment.CenterVertically),
                ) {
                    FlowRow(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                        itemVerticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            when (serverState) { "locked" -> "잠김"; "unlocked" -> "열림"; else -> "잠금 상태 확인 안 됨" },
                            style = emphasizedHeadlineLarge(), color = scheme.onSurface,
                        )
                    }
                    if (state.checking) LinearProgressIndicator(Modifier.fillMaxWidth())
                    if (actions.ownerFeatures) Column(
                        Modifier.fillMaxWidth().clip(RoundedCornerShape(14.dp)).background(timerSurface)
                            .padding(horizontal = 18.dp, vertical = if (verticalInset == 8.dp) 10.dp else 24.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Text("남은 시간", style = MaterialTheme.typography.labelLarge, color = accent)
                        val summary = state.bank
                        if (summary != null) {
                            Text(Bank.hms(summary.balance), style = timerStyle, color = accent,
                                autoSize = TextAutoSize.StepBased(minFontSize = 16.sp, maxFontSize = timerStyle.fontSize),
                                softWrap = false, maxLines = 1)
                        } else if (!state.checking) {
                            Text("잔액을 불러오지 못했어요", style = MaterialTheme.typography.titleMedium, color = accent)
                        }
                    }
                    state.enforceStatus?.takeUnless {
                        it == "PC 차단 규칙 적용됨" || it == "PC 차단 해제됨" || it == "PC 차단 확인이 이미 실행 중"
                    }?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = scheme.onSurfaceVariant) }
                    UnlockControls(state, actions)
                    if (state.issues.isNotEmpty()) {
                        Text(
                            state.issues.joinToString("  ·  "),
                            style = MaterialTheme.typography.bodySmall, color = scheme.onErrorContainer,
                            modifier = Modifier.clip(RoundedCornerShape(8.dp)).background(scheme.errorContainer)
                                .padding(horizontal = 12.dp, vertical = 8.dp),
                        )
                    }
                }
            }
            if (!keyboardOpen) {
                OuterlockFabMenu(
                    open = menu,
                    onOpenChange = { menu = it },
                    onRefresh = { if (!state.checking) actions.checkNow() },
                    onLedger = { if (state.bank != null) showLedger = true },
                    onSetup = { actions.toggleSetup() },
                    modifier = Modifier.widthIn(max = 520.dp).fillMaxWidth(),
                )
            }
        }
    }

    val bank = state.bank
    if (showLedger && bank != null) {
        ModalBottomSheet(
            onDismissRequest = { showLedger = false },
            sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        ) { LedgerList(bank) }
    }
    if (state.showSetup) {
        ModalBottomSheet(
            onDismissRequest = { actions.toggleSetup() },
            sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true),
        ) { SetupList(state, actions, settingsControls) }
    }
    if (state.showGroups) {
        AlertDialog(
            onDismissRequest = { state.showGroups = false },
            title = { Text("잠글 포커스 그룹") },
            text = {
                Column {
                    state.groups.forEach { group ->
                        TextButton(onClick = { actions.selectGroup(group) }, modifier = Modifier.fillMaxWidth()) {
                            Text(group.name, modifier = Modifier.fillMaxWidth())
                        }
                    }
                }
            },
            confirmButton = {},
            dismissButton = { TextButton(onClick = { state.showGroups = false }) { Text("닫기") } },
        )
    }
}

@Composable
private fun LedgerList(bank: BankSummary) {
    val scheme = MaterialTheme.colorScheme
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .verticalScroll(rememberScrollState())
            .navigationBarsPadding()
            .padding(horizontal = 20.dp)
            .padding(bottom = 24.dp),
    ) {
        Text(
            "잔액은 매일 00:00에 10%씩 줄어요. 번 날 안에 쓰는 게 이득이에요.",
            style = MaterialTheme.typography.bodyMedium,
            color = scheme.onSurfaceVariant,
            modifier = Modifier.padding(start = 8.dp, top = 8.dp),
        )
        bank.entries.groupBy { Bank.day(it.at) }.forEach { (day, rows) ->
            Text(
                day,
                style = emphasizedTitleMedium(),
                color = scheme.onSurfaceVariant,
                modifier = Modifier.padding(start = 8.dp, top = 24.dp, bottom = 8.dp),
            )
            Column(verticalArrangement = Arrangement.spacedBy(3.dp)) {
                rows.forEachIndexed { idx, e ->
                    val big = 26.dp
                    val small = 6.dp
                    val shape = RoundedCornerShape(
                        topStart = if (idx == 0) big else small,
                        topEnd = if (idx == 0) big else small,
                        bottomStart = if (idx == rows.lastIndex) big else small,
                        bottomEnd = if (idx == rows.lastIndex) big else small,
                    )
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(shape)
                            .background(if (e.delta >= 0) scheme.tertiaryContainer.copy(alpha = 0.6f) else scheme.surfaceContainer)
                            .padding(horizontal = 18.dp, vertical = 14.dp),
                    ) {
                        Text(
                            (if (e.delta >= 0) "+" else "\u2212") + Bank.hms(e.delta),
                            style = emphasizedTitleMedium().copy(fontWeight = FontWeight.ExtraBold),
                            color = scheme.onSurface,
                            modifier = Modifier.width(104.dp),
                        )
                        Column(modifier = Modifier.weight(1f)) {
                            Text(e.reason, style = MaterialTheme.typography.bodyMedium, maxLines = 3)
                            Text(
                                Bank.time(e.at) + "  \u00b7  잔액 " + Bank.hms(e.balanceAfter),
                                style = MaterialTheme.typography.bodySmall,
                                color = scheme.onSurfaceVariant,
                                modifier = Modifier.padding(top = 2.dp),
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun SetupList(state: OuterlockState, actions: OuterlockActions, settingsControls: @Composable () -> Unit) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .verticalScroll(rememberScrollState())
            .navigationBarsPadding()
            .padding(horizontal = 24.dp)
            .padding(bottom = 28.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        TextField(
            value = state.urlText,
            onValueChange = { state.urlText = it },
            label = { Text("신호판 주소 (/status)") },
            singleLine = true,
            shape = RoundedCornerShape(20.dp),
            modifier = Modifier.fillMaxWidth(),
        )
        if (actions.showsPhoneSetup) {
            Button(
                onClick = { actions.pickGroup() },
                enabled = !state.loadingGroups,
                modifier = Modifier.fillMaxWidth().height(56.dp),
            ) { Text(if (state.loadingGroups) "그룹 불러오는 중" else "잠글 포커스 그룹 고르기", style = emphasizedTitleMedium()) }
            ConnectedTwoActions(
                leadLabel = "Curbox 권한",
                trailLabel = "배터리 제외",
                onLead = actions::requestCurboxPermission,
                onTrail = actions::requestBatteryExemption,
                modifier = Modifier.fillMaxWidth(),
            )
        }
        if (actions.canOpenHomeSettings) {
            OutlinedButton(onClick = { actions.openHomeSettings() }, modifier = Modifier.fillMaxWidth().height(56.dp)) { Text("집 도착 설정", style = emphasizedTitleMedium()) }
        }
        if (actions.canOpenPasskey) {
            OutlinedButton(onClick = { actions.openPasskey() }, modifier = Modifier.fillMaxWidth().height(56.dp)) { Text("패스키 등록", style = emphasizedTitleMedium()) }
        }
        settingsControls()
    }
}
