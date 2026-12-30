package dev.rycont.outerlock

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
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
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp

/** UI state only. Logic (permissions, key store, server save) stays in the Activity; this form just shows and forwards. */
class HomeFormState {
    var capturing by mutableStateOf(false)
    var captureMessage by mutableStateOf("")
    var candidateLatitude by mutableStateOf<Double?>(null)
    var candidateLongitude by mutableStateOf<Double?>(null)
    var candidateAccuracy by mutableStateOf<Float?>(null)
    var latitude by mutableStateOf("")
    var longitude by mutableStateOf("")
    var radius by mutableStateOf("150")
    var status by mutableStateOf("")
}

interface HomeFormActions {
    fun captureCurrentLocation() {}
    fun acceptCapturedLocation() {}
    fun dismissCapturedLocation() {}
    fun requestFineLocation()
    fun openLocationSettings()
    fun saveHome()
    fun close()
}

/** 메인 화면과 같은 테마·SUIT 서식·둥근 입력창·56dp 버튼으로 맞춘 집 도착 설정. 문구와 동작은 그대로다. */
@Composable
fun HomeSettingsForm(state: HomeFormState, actions: HomeFormActions) {
    val scheme = MaterialTheme.colorScheme
    if (state.candidateLatitude != null) AlertDialog(
        onDismissRequest = actions::dismissCapturedLocation,
        title = { Text("이 위치를 집 위치로 입력할까요?") },
        text = { Text("위도 ${state.candidateLatitude}\n경도 ${state.candidateLongitude}\n예상 정확도 ±${state.candidateAccuracy?.toInt()}m\n\n지금 집에 있는지 직접 확인해 주세요. 정확도보다 작은 반경은 부정확할 수 있어요. 입력 후에도 아래 저장 버튼을 눌러야 등록됩니다.") },
        confirmButton = { TextButton(onClick = actions::acceptCapturedLocation) { Text("이 위치 입력") } },
        dismissButton = { TextButton(onClick = actions::dismissCapturedLocation) { Text("취소") } },
    )
    Column(
        Modifier.fillMaxSize().background(scheme.background).statusBarsPadding().navigationBarsPadding().imePadding()
            .verticalScroll(rememberScrollState()).padding(horizontal = 24.dp).padding(top = 16.dp, bottom = 28.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        Text("집 도착 시 사회적상황 모드 종료", style = emphasizedHeadlineLarge(), color = scheme.onSurface)
        Text(
            "집 위치는 자동 추측하지 않습니다. 현재 위치를 가져오거나 직접 입력한 뒤, 집 위치와 반경을 확인하고 저장하세요. 도착 감지는 지연되거나 누락될 수 있어요. 직접 잠그기 버튼은 계속 사용할 수 있습니다.",
            style = MaterialTheme.typography.bodyMedium, color = scheme.onSurfaceVariant,
        )
        Button(onClick = actions::captureCurrentLocation, enabled = !state.capturing, modifier = Modifier.fillMaxWidth().height(56.dp)) {
            Text(if (state.capturing) "현재 위치 확인 중…" else "현재 위치로 집 위치 입력", style = emphasizedTitleMedium())
        }
        if (state.captureMessage.isNotBlank()) Text(state.captureMessage, style = MaterialTheme.typography.bodyMedium, color = scheme.onSurfaceVariant)
        val number = KeyboardOptions(keyboardType = KeyboardType.Ascii)   // keeps the minus sign available, like the old signed-decimal field
        TextField(state.latitude, { state.latitude = it }, label = { Text("위도 (-90~90)") }, singleLine = true, keyboardOptions = number, shape = RoundedCornerShape(20.dp), modifier = Modifier.fillMaxWidth())
        TextField(state.longitude, { state.longitude = it }, label = { Text("경도 (-180~180)") }, singleLine = true, keyboardOptions = number, shape = RoundedCornerShape(20.dp), modifier = Modifier.fillMaxWidth())
        TextField(state.radius, { state.radius = it }, label = { Text("반경 (미터, 100~1000)") }, singleLine = true, keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number), shape = RoundedCornerShape(20.dp), modifier = Modifier.fillMaxWidth())

        Text("저장하려면 패스키 로그인이 필요해요. 위치 좌표는 기기에만 저장됩니다.",
            style = MaterialTheme.typography.bodyMedium, color = scheme.onSurfaceVariant)

        if (state.status.isNotEmpty()) Text(state.status, style = MaterialTheme.typography.bodyMedium, color = scheme.onSurface, modifier = Modifier.padding(top = 8.dp))
        ConnectedTwoActions(
            leadLabel = "1. 정확한 위치 권한 허용",
            trailLabel = "2. 설정에서 위치를 항상 허용",
            onLead = actions::requestFineLocation,
            onTrail = actions::openLocationSettings,
            modifier = Modifier.fillMaxWidth(),
        )
        Button(onClick = actions::saveHome, modifier = Modifier.fillMaxWidth().height(56.dp)) { Text("입력한 집 위치 승인 및 저장", style = emphasizedTitleMedium()) }
        TextButton(onClick = actions::close, modifier = Modifier.fillMaxWidth()) { Text("닫기") }
    }
}
