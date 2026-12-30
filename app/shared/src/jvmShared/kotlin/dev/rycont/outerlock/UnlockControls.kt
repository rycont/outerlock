package dev.rycont.outerlock

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TextField
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp

/** One unlock button and one lock button. The price shown is the price sent. */
@Composable
fun UnlockControls(state: OuterlockState, actions: OuterlockActions) {
    val terms = state.unlockTerms ?: return
    val scheme = MaterialTheme.colorScheme
    val open = state.serverState == "unlocked"
    var asking by remember { mutableStateOf<Int?>(null) }
    var minutes by remember { mutableStateOf("") }
    val valid = minutes.toIntOrNull()?.takeIf { it in 1..OwnerApi.MAX_MINUTES }
    asking?.let { rate ->
        AlertDialog(
            onDismissRequest = { asking = null },
            title = { Text("몇 분 쓸래요?") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    Text(
                        if (rate == 1) "정한 시간만큼 먼저 차감해요. 일찍 잠그면 남은 시간은 돌려드려요."
                        else "긴급 해제는 2배를 먼저 차감하고, 잔액이 부족하면 마이너스가 돼요. 일찍 잠그면 남은 몫은 돌려드려요. 소명이 인정되면 1배를 복원해요.",
                    )
                    TextField(
                        minutes, { minutes = it.filter(Char::isDigit).take(6) },
                        label = { Text("분") }, singleLine = true,
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                    )
                }
            },
            confirmButton = {
                TextButton(enabled = valid != null && !state.unlockBusy, onClick = {
                    valid?.let { asking = null; actions.unlock(it, rate) }
                }) { Text("해제하기") }
            },
            dismissButton = { TextButton(onClick = { asking = null }) { Text("취소") } },
        )
    }
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        if (terms.social) Text("사회적 상황 모드", style = emphasizedTitleMedium(), color = scheme.onSurface)
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            if (terms.social) {
                OutlinedButton(actions::disableSocialMode, Modifier.weight(1f).heightIn(min = 56.dp), enabled = !state.unlockBusy) {
                    Text("모드 끄기", maxLines = 1, softWrap = false)
                }
            }
            Button(
                onClick = { if (open) actions.lockNow() else { minutes = ""; asking = terms.rate } },
                enabled = !state.unlockBusy && state.serverState.isNotEmpty(),
                modifier = Modifier.weight(1f).heightIn(min = 56.dp),
            ) { Text(if (open) "지금 잠그기" else if (terms.social) "해제하기" else "긴급 해제", style = emphasizedTitleMedium()) }
        }
    }
}

fun ownerMessage(result: OwnerResult, accepted: String): String = when (result) {
    OwnerResult.OK -> accepted
    OwnerResult.SIGN_IN -> "설정에서 패스키로 로그인한 뒤 다시 시도해 주세요."
    OwnerResult.ALREADY_OPEN -> "이미 열려 있어요."
    OwnerResult.RATE_CHANGED -> "차감 비율이 바뀌었어요. 화면을 확인하고 다시 시도해 주세요."
    OwnerResult.INSUFFICIENT -> "사용 가능한 시간이 부족해요."
    OwnerResult.REFUSED -> "지금은 이 요청을 사용할 수 없어요."
    OwnerResult.UNVERIFIED -> "서버 반영을 확인하지 못했어요. 잠금 상태를 먼저 확인해 주세요."
}
