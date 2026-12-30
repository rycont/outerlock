package dev.rycont.outerlock

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import java.awt.HeadlessException
import java.awt.Toolkit
import java.awt.datatransfer.Clipboard
import java.awt.datatransfer.StringSelection
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

@Composable
internal fun FlatpakCliReadbackPanel(content: @Composable () -> Unit) {
    var checking by remember { mutableStateOf(false) }
    var verifying by remember { mutableStateOf(false) }
    var result by remember { mutableStateOf(CliReadback.UNVERIFIED) }
    var readNumber by remember { mutableStateOf(0) }
    val scope = rememberCoroutineScope()
    val lastCheck = remember { FlatpakCliLastCheck.current() }
    LaunchedEffect(lastCheck) {
        if (checking) return@LaunchedEffect
        checking = true
        verifying = true
        try {
            result = withContext(Dispatchers.IO) {
                val id = lastCheck?.read() ?: return@withContext CliReadback.UNVERIFIED
                when (val latest = FlatpakCliPortal.recheck(id)) {
                    CliReadback.ENTRY_PRESENT -> latest
                    CliReadback.ENTRY_ABSENT, CliReadback.OTHER_HOOK_ENTRY -> {
                        runCatching { lastCheck.forget() }
                        latest
                    }
                    else -> CliReadback.PREVIOUS_ENTRY_PRESENT
                }
            }
        } finally {
            checking = false
            verifying = false
        }
    }
    val offerGuidance = remember { FlatpakCliLayout.canOfferConditionalGuidance() }
    LaunchedEffect(readNumber, checking, result) {
        if (readNumber > 0 && !checking && result in setOf(
                CliReadback.ENTRY_ABSENT, CliReadback.OTHER_HOOK_ENTRY,
            )) {
            delay(30_000)
            result = result.afterSnapshotExpiry()
        }
    }
    Column(Modifier.fillMaxSize()) {
        FlatpakCliRegistrationCard(
            offerGuidance, checking, result,
            onMissingFile = { result = CliReadback.REPORTED_NO_CONFIG },
            onCheck = {
                result = CliReadback.FILE_NOT_READ
                checking = true
                scope.launch {
                    try {
                        result = withContext(Dispatchers.IO) {
                            FlatpakCliPortal.readback(onFound = { id ->
                                runCatching { lastCheck?.record(id) }
                            }) {
                                scope.launch { if (checking) verifying = true }
                            }.also { status ->
                                if (status == CliReadback.ENTRY_ABSENT || status == CliReadback.OTHER_HOOK_ENTRY) {
                                    runCatching { lastCheck?.forget() }
                                }
                            }
                        }
                        readNumber++
                    } finally {
                        checking = false
                        verifying = false
                    }
                }
            },
            verifying = verifying,
            manualCheck = readNumber > 0,
        )
        Box(Modifier.weight(1f).fillMaxWidth()) { content() }
    }
}

internal fun copyRegistrationLine(
    line: String,
    clipboard: () -> Clipboard = { Toolkit.getDefaultToolkit().systemClipboard },
): Boolean = try {
    clipboard().setContents(StringSelection(line), null)
    true
} catch (_: IllegalStateException) {
    false
} catch (_: SecurityException) {
    false
} catch (_: HeadlessException) {
    false
}

internal fun missingConfigCreationCommand(offerGuidance: Boolean, checking: Boolean, result: CliReadback): String? =
    "sudo sh -c 'set -C; umask 022; : > /etc/ld.so.preload'"
        .takeIf { offerGuidance && !checking && result == CliReadback.REPORTED_NO_CONFIG }

internal fun showCliRegistrationCard(result: CliReadback): Boolean = result != CliReadback.ENTRY_PRESENT

@Composable
internal fun FlatpakCliRegistrationCard(
    offerGuidance: Boolean,
    checking: Boolean,
    result: CliReadback,
    onMissingFile: () -> Unit,
    onCheck: () -> Unit,
    verifying: Boolean = false,
    manualCheck: Boolean = false,
) {
    if (!showCliRegistrationCard(result)) return
    val message = when (result) {
        CliReadback.UNVERIFIED -> "호스트 설정 파일에서 CLI·네트워크 차단 등록 항목을 확인할 수 있어요."
        CliReadback.CANCELLED -> "파일 확인을 취소했어요. 확인하려면 호스트 설정 파일을 다시 선택하세요."
        CliReadback.FILE_NOT_READ -> "호스트 설정 파일을 읽지 못했어요. 실제 /etc/ld.so.preload를 다시 선택하세요."
        CliReadback.REPORTED_NO_CONFIG -> "호스트 설정 파일 만들기"
        CliReadback.WRONG_FILE -> "호스트의 /etc/ld.so.preload 파일을 확인하지 못했어요."
        CliReadback.ENTRY_ABSENT -> "호스트 설정 파일에 지정된 시스템 등록 항목이 없어요."
        CliReadback.OTHER_HOOK_ENTRY -> "다른 Outerlock 훅 항목이 있어요. 새 줄을 추가하지 말고 기존 등록을 먼저 확인하세요."
        CliReadback.ENTRY_PRESENT -> null
        CliReadback.PREVIOUS_ENTRY_PRESENT -> "마지막 확인에서 CLI·네트워크 차단 등록 항목을 찾았어요."
    }
    val registrationLine = FlatpakCliLayout.registrationLine(offerGuidance && manualCheck, checking, result)
    val createConfig = missingConfigCreationCommand(offerGuidance, checking, result)
    var copyFeedback by remember(registrationLine) { mutableStateOf<Boolean?>(null) }
    var copyAttempt by remember(registrationLine) { mutableIntStateOf(0) }
    LaunchedEffect(registrationLine, copyAttempt) {
        if (copyAttempt > 0) {
            delay(1600)
            copyFeedback = null
        }
    }
    Surface(Modifier.fillMaxWidth(), color = MaterialTheme.colorScheme.surfaceVariant) {
        Column(Modifier.padding(start = 16.dp, end = 16.dp, top = 10.dp)) {
            Text("CLI·네트워크 차단 등록 확인", style = MaterialTheme.typography.titleSmall)
            val status = when {
                checking && verifying -> "호스트 등록 항목을 확인하고 있어요."
                checking -> "호스트 설정 파일 선택을 기다리고 있어요."
                else -> message.orEmpty()
            }
            Text(status, modifier = Modifier.padding(top = 4.dp), style = MaterialTheme.typography.bodySmall)
            if (registrationLine != null) {
                Text("호스트 파일과 상위 경로는 모두 root 소유여야 하며, root 외에는 수정할 수 없어야 해요.",
                    modifier = Modifier.padding(top = 4.dp), style = MaterialTheme.typography.bodySmall)
                Text("앱은 호스트 권한과 호환성을 확인할 수 없어요.",
                    modifier = Modifier.padding(top = 2.dp), style = MaterialTheme.typography.bodySmall)
                Text("조건을 충족할 때만 /etc/ld.so.preload에 한 줄을 추가하세요. 이 한 줄이 CLI 실행과 네트워크 차단을 모두 등록해요.",
                    modifier = Modifier.padding(top = 4.dp), style = MaterialTheme.typography.bodySmall)
                SelectionContainer {
                    Text(registrationLine, modifier = Modifier.padding(top = 4.dp),
                        style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace))
                }
                TextButton(onClick = {
                    copyFeedback = copyRegistrationLine(registrationLine)
                    copyAttempt++
                }) {
                    Text(when (copyFeedback) {
                        true -> "복사했어요"
                        false -> "복사하지 못했어요. 다시 시도"
                        null -> "한 줄 복사"
                    })
                }
            } else if (createConfig != null) {
                Text("파일이 없을 때만 호스트 터미널에서 아래 명령으로 root 권한으로 만드세요.",
                    modifier = Modifier.padding(top = 4.dp), style = MaterialTheme.typography.bodySmall)
                SelectionContainer {
                    Text(createConfig, modifier = Modifier.padding(top = 4.dp),
                        style = MaterialTheme.typography.bodySmall.copy(fontFamily = FontFamily.Monospace))
                }
                Text("파일을 만든 뒤 다시 선택하세요. 이미 있으면 명령을 실행하지 말고 그대로 선택하세요.",
                    modifier = Modifier.padding(top = 4.dp), style = MaterialTheme.typography.bodySmall)
            } else if (!offerGuidance) {
                Text("사용자 설치 또는 확인되지 않은 시스템 설치에서는 등록을 지원하지 않아요.",
                    modifier = Modifier.padding(top = 4.dp), style = MaterialTheme.typography.bodySmall)
            }
            Text("등록한 항목은 Flatpak을 제거하기 전에 먼저 지우세요.",
                modifier = Modifier.padding(top = 4.dp), style = MaterialTheme.typography.bodySmall)
            TextButton(enabled = !checking, onClick = onCheck) {
                Text("호스트 등록 항목 확인")
            }
            if (offerGuidance && !checking && result in setOf(
                    CliReadback.UNVERIFIED, CliReadback.FILE_NOT_READ, CliReadback.CANCELLED, CliReadback.WRONG_FILE,
                )) {
                TextButton(onClick = onMissingFile) { Text("설정 파일이 없을 때 만드는 방법") }
            }
        }
    }
}
