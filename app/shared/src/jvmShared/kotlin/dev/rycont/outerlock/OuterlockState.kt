package dev.rycont.outerlock

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue

data class FocusGroup(val id: String, val name: String)

/** 화면 상태. 플랫폼(Android Activity / 데스크톱 main)이 채우고 MainScreen이 읽는다. */
class OuterlockState {
    /** null until a signed-in owner has read the current price. */
    var unlockTerms by mutableStateOf<UnlockTerms?>(null)
    var unlockBusy by mutableStateOf(false)
    var urlText by mutableStateOf("")
    var issues by mutableStateOf(listOf<String>())
    var lastCheck by mutableStateOf("아직 확인 안 함")
    var serverState by mutableStateOf("")
    var bank by mutableStateOf<BankSummary?>(null)
    var setupComplete by mutableStateOf(false)
    var showSetup by mutableStateOf(true)
    var groups by mutableStateOf(listOf<FocusGroup>())
    var showGroups by mutableStateOf(false)
    var loadingGroups by mutableStateOf(false)
    var checking by mutableStateOf(false)
    /** 데스크톱 집행기가 채우는 PC 차단 상태 한 줄. Android는 null로 둔다. */
    var enforceStatus by mutableStateOf<String?>(null)
}

/** MainScreen이 플랫폼에 요청하는 동작들. */
interface OuterlockActions {
    /** Only an app that can sign the owner in shows the balance and unlock controls. */
    val ownerFeatures: Boolean get() = false
    fun unlock(minutes: Int, rate: Int) {}
    fun lockNow() {}
    fun disableSocialMode() {}
    fun checkNow()
    fun toggleSetup()
    fun saveUrl()
    val showsPhoneSetup: Boolean get() = false
    fun pickGroup() {}
    fun selectGroup(group: FocusGroup) {}
    fun requestCurboxPermission() {}
    fun requestBatteryExemption() {}
    /** Only the Android app has a home-arrival screen. Default: not offered. */
    val canOpenHomeSettings: Boolean get() = false
    fun openHomeSettings() {}
    /** Only the Android app can register a device passkey. Default: not offered. */
    val canOpenPasskey: Boolean get() = false
    fun openPasskey() {}
}
