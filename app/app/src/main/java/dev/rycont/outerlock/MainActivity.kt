package dev.rycont.outerlock

import android.annotation.SuppressLint
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.widget.Toast
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.ui.Modifier
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONArray
import rikka.shizuku.Shizuku

/** Curbox 포커스 그룹 하나. id로 잠그고 name으로 보여준다. */
/** 설정 화면. 평소엔 열 일이 없고, URL 넣고 그룹 고르는 데만 쓴다. */
class MainActivity : ComponentActivity(), OuterlockActions {

    val ui = OuterlockState()
    private var ownerJob: Job? = null
    private var foreground = false
    /** 문제 있는 것만. 정상 상태는 보여주지 않는다. */
    private var setupTouched = false

    private val notificationPermission =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
            if (!granted) toast("알림 권한이 없으면 잠금 전환 알림이 안 뜹니다")
            refreshStatus()
        }

    private val curboxPermission =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { refreshStatus() }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        ShizukuWake.attach(this)
        ui.urlText = Prefs.url(this)
        enableEdgeToEdge()
        setContent {
            OuterlockTheme {
                MainScreen(ui, this@MainActivity)
            }
        }
        // 알람이 한 번도 안 걸린 상태(설치 직후)를 여기서 메운다.
        TickReceiver.schedule(this)
        // 실시간 잠금 힌트 링크. 앱을 열 때마다 시도하므로 설치 직후 한 번 열면 켜진다.
        PhoneLink.start(this)
        // 앱을 열 때는 주기와 무관하게 업데이트를 확인한다. 새 버전이 있으면 받아서 설치 확인까지 간다.
        lifecycleScope.launch(Dispatchers.IO) {
            Update.checkNow(this@MainActivity)
        }
        requestNotificationPermission()
        requestShizukuPermission()
    }

    private val shizukuPermissionListener =
        Shizuku.OnRequestPermissionResultListener { _, grantResult ->
            if (grantResult == PackageManager.PERMISSION_GRANTED) toast("Shizuku 사용 허용됨")
            refreshStatus()
        }

    /** Shizuku 권한은 앱을 열었을 때만 요청한다(백그라운드 틱에서 UI를 띄우지 않는다). */
    private fun requestShizukuPermission() {
        runCatching { Shizuku.addRequestPermissionResultListener(shizukuPermissionListener) }
        runCatching {
            if (!Shizuku.pingBinder()) return
            if (Shizuku.checkSelfPermission() == PackageManager.PERMISSION_GRANTED) return
            if (Shizuku.shouldShowRequestPermissionRationale()) return
            Shizuku.requestPermission(1001)
        }
    }

    override fun onResume() {
        super.onResume()
        foreground = true
        refreshStatus()
        watchOwner()
    }

    override fun onPause() {
        foreground = false
        ownerJob?.cancel()
        ui.unlockTerms = null
        super.onPause()
    }

    /** Price and balance come from the server; they are re-read while the screen is open. */
    private fun watchOwner() {
        ownerJob?.cancel()
        if (!foreground) return
        ownerJob = lifecycleScope.launch {
            while (foreground) {
                val (terms, summary) = withContext(Dispatchers.IO) {
                    val session = OwnerSession.get(this@MainActivity)
                    session.api.terms() to session.bank()
                }
                ui.unlockTerms = terms
                if (summary != null) ui.bank = summary
                delay(60_000)
            }
        }
    }

    override fun unlock(minutes: Int, rate: Int) = ownerAction("해제했어요.") { unlock(minutes, rate) }

    override fun lockNow() = ownerAction("잠갔어요.") { lock() }

    override fun disableSocialMode() = ownerAction("사회적 상황 모드를 껐어요.") { socialOff() }

    private fun ownerAction(accepted: String, request: OwnerApi.() -> OwnerResult) {
        if (!foreground || ui.unlockBusy) return
        ui.unlockBusy = true
        lifecycleScope.launch {
            try {
                val result = withContext(Dispatchers.IO) { OwnerSession.get(this@MainActivity).api.request() }
                toast(ownerMessage(result, accepted))
                if (result == OwnerResult.OK || result == OwnerResult.UNVERIFIED) {
                    withContext(Dispatchers.IO) { runCatching { Tick.run(this@MainActivity) } }
                    refreshStatus()
                }
            } finally {
                ui.unlockBusy = false
                watchOwner()
            }
        }
    }

    override val ownerFeatures: Boolean get() = true
    override val canOpenHomeSettings: Boolean get() = true
    override fun openHomeSettings() { startActivity(Intent(this, HomeSettingsActivity::class.java)) }
    override val canOpenPasskey: Boolean get() = true
    override fun openPasskey() { startActivity(Intent(this, PasskeyActivity::class.java)) }
    fun refreshStatus() {
        val installed = Curbox.resolvePackage(this) != null
        val group = Prefs.groupName(this)
        val list = mutableListOf<String>()
        if (!installed) list += "Curbox가 안 보임"
        if (group.isBlank()) list += "포커스 그룹 미선택"
        if (!exemptFromBatteryOptimization()) list += "배터리 최적화 적용 중 (자동 잠금 안 됨)"
        if (!notificationGranted()) list += "알림 꺼짐"
        ui.issues = list
        ui.lastCheck = listOf(Prefs.lastResult(this),
            UpdateDiag.display(updateDiagStore(this)).takeIf { it.isNotBlank() }?.let { "업데이트 진단 · $it" }.orEmpty(),
        ).filter { it.isNotBlank() }.joinToString("\n")
        val complete = installed && group.isNotBlank()
        if (complete != ui.setupComplete) {
            ui.setupComplete = complete
            if (!setupTouched) ui.showSetup = !complete
        }
        
        ui.serverState = Prefs.lastNotified(this)
    }

    override fun toggleSetup() {
        setupTouched = true
        ui.showSetup = !ui.showSetup
    }

    /** 절전 대상이면 알람이 안 깨어나서 자동 잠금이 통째로 죽는다. 그래서 상태로 보여준다. */
    private fun exemptFromBatteryOptimization(): Boolean {
        val pm = getSystemService(POWER_SERVICE) as android.os.PowerManager
        return pm.isIgnoringBatteryOptimizations(packageName)
    }

    @SuppressLint("BatteryLife")
    override fun requestBatteryExemption() {
        if (exemptFromBatteryOptimization()) {
            toast("이미 제외돼 있습니다")
            return
        }
        startActivity(
            Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS)
                .setData(Uri.parse("package:$packageName")),
        )
    }

    override fun saveUrl() {
        Prefs.setConfig(this, ui.urlText.trim(), Prefs.groupId(this), Prefs.groupName(this))
    }

    override val showsPhoneSetup = true

    override fun requestCurboxPermission() {
        val pkg = Curbox.resolvePackage(this)
        if (pkg == null) {
            toast("Curbox를 못 찾았습니다")
            return
        }
        curboxPermission.launch(Intent(Curbox.PERMISSION_ACTION).setPackage(pkg))
    }

    /** 포커스 그룹 목록을 받아 고르게 한다. 바인더 호출이라 백그라운드에서. */
    override fun pickGroup() {
        saveUrl()
        ui.loadingGroups = true
        lifecycleScope.launch {
            val raw = withContext(Dispatchers.IO) {
                Curbox.connect(this@MainActivity)?.use { curbox ->
                    if (!curbox.isGranted) null else curbox.list("FOCUS_GROUPS")
                }
            }
            ui.loadingGroups = false
            if (raw == null) {
                toast("Curbox 연결 실패거나 권한이 없습니다")
                return@launch
            }
            val array = runCatching { JSONArray(raw) }.getOrNull()
            if (array == null || array.length() == 0) {
                toast(if (array == null) "목록 형식 오류" else "Curbox에 포커스 그룹이 없습니다")
                return@launch
            }
            ui.groups = (0 until array.length()).map {
                val item = array.getJSONObject(it)
                FocusGroup(item.optString("id"), item.optString("name"))
            }
            ui.showGroups = true
        }
    }

    override fun selectGroup(group: FocusGroup) {
        Prefs.setConfig(this, ui.urlText.trim(), group.id, group.name)
        ui.showGroups = false
        refreshStatus()
    }

    override fun checkNow() {
        watchOwner()
        saveUrl()
        ui.checking = true
        lifecycleScope.launch {
            val result = withContext(Dispatchers.IO) {
                runCatching { Tick.runRecheck(this@MainActivity) }.getOrElse {
                    android.util.Log.w("OuterlockTick", "manual recheck failed", it)
                    Tick.Result("오류: ${it.javaClass.simpleName}", "차단 상태를 확인하지 못했어요. 다시 시도해 주세요.")
                }
            }
            android.util.Log.i("OuterlockTick", "manual: ${result.details}")
            Prefs.setLastResult(this@MainActivity, result.message)
            ui.checking = false
            refreshStatus()
            toast(result.message)
        }
    }

    /** API 33+는 잠금 전환 알림에 런타임 권한이 필요하다. 없으면 알림만 조용히 안 뜬다. */
    private fun requestNotificationPermission() {
        if (Build.VERSION.SDK_INT < 33) return
        if (checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) ==
            PackageManager.PERMISSION_GRANTED
        ) return
        notificationPermission.launch(android.Manifest.permission.POST_NOTIFICATIONS)
    }

    private fun notificationGranted(): Boolean {
        if (Build.VERSION.SDK_INT < 33) return true
        return checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) ==
            PackageManager.PERMISSION_GRANTED
    }

    private fun toast(text: String) = Toast.makeText(this, text, Toast.LENGTH_SHORT).show()
}

