package dev.rycont.outerlock

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

@Composable
internal fun FlatpakZenInstallPanel(content: @Composable (settingsControls: @Composable () -> Unit) -> Unit) {
    FlatpakZenInstallPanel(remember { ZenInstallAcknowledgment.local() }, content)
}

@Composable
private fun FlatpakZenInstallPanel(acknowledgment: ZenInstallAcknowledgment, content: @Composable (settingsControls: @Composable () -> Unit) -> Unit) {
    val scope = rememberCoroutineScope()
    var opening by remember { mutableStateOf(false) }
    var choosingBrowser by remember { mutableStateOf(false) }
    var message by remember { mutableStateOf<String?>(null) }
    var showInstructions by remember { mutableStateOf(false) }
    var acknowledged by remember(acknowledgment) { mutableStateOf(acknowledgment.acknowledged()) }
    var saving by remember { mutableStateOf(false) }
    fun acknowledge() {
        saving = true
        message = null
        scope.launch {
            try {
                val saved = withContext(Dispatchers.IO) { runCatching { acknowledgment.set(true) }.isSuccess }
                if (saved) acknowledged = true else message = "설정을 저장하지 못했어요. 다시 시도해 주세요."
            } finally {
                saving = false
            }
        }
    }
    val instructions: @Composable () -> Unit = {
        Column(Modifier.fillMaxWidth()) {
            FilledTonalButton(enabled = !opening && !saving, onClick = {
                opening = true
                message = null
                scope.launch {
                    try {
                        val opened = withContext(Dispatchers.IO) {
                            runCatching {
                                ZenExtensionRelease.openFromFlatpak {
                                    scope.launch { if (opening) choosingBrowser = true }
                                }
                            }.getOrNull()
                        }
                        message = when (opened) {
                            ZenOpenResult.HANDED_OFF -> "Zen에서 추가를 눌러 설치하세요."
                            ZenOpenResult.CANCELLED -> "브라우저 선택을 취소했어요."
                            ZenOpenResult.FAILED -> "Zen을 열지 못했어요. 다시 시도해 주세요."
                            null -> "설치 파일을 받지 못했어요. 다시 시도해 주세요."
                        }
                    } finally {
                        opening = false
                        choosingBrowser = false
                    }
                }
            }) {
                Text(when {
                    choosingBrowser -> "브라우저 선택 대기 중…"
                    opening -> "설치 파일 확인 중…"
                    else -> "Zen에 확장 설치"
                })
            }
            message?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
        }
    }
    Column(Modifier.fillMaxSize()) {
        if (!acknowledged) {
            Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp)) {
                instructions()
                TextButton(enabled = !opening && !saving, onClick = ::acknowledge) { Text("설치했어요") }
            }
        }
        Box(Modifier.weight(1f)) {
            content {
                TextButton(onClick = { message = null; showInstructions = true }) {
                    Text("Zen 설치 안내 다시 보기")
                }
            }
        }
    }
    if (showInstructions) {
        AlertDialog(onDismissRequest = { showInstructions = false }, title = { Text("Zen 설치 안내") },
            text = instructions,
            confirmButton = { TextButton(onClick = { showInstructions = false }) { Text("닫기") } })
    }
}
