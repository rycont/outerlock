package dev.rycont.outerlock

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.widget.Toast

/** A non-exported notification target. Android's installer owns session state. */
class ConfirmUpdateActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        @Suppress("DEPRECATION")
        val confirm = intent.getParcelableExtra<Intent>(Intent.EXTRA_INTENT)
        val id = intent.getIntExtra(Update.EXTRA_SESSION, -1)
        val stamp = intent.getLongExtra(Update.EXTRA_GENERATION, 0L)
        if (confirm == null || id < 0 || stamp <= 0 || intent.action != Update.ACTION_CONFIRM_UPDATE ||
            intent.dataString != "outerlock://confirm/$id/$stamp") { finish(); return }
        val app = applicationContext
        Thread {
            val pending = Update.pendingConfirmation(app, id)
            val allowed = pending && runCatching { Tick.withPlayStoreOpen(app) { Update.pendingConfirmation(app, id) } == true }.getOrDefault(false)
            runOnUiThread {
                if (isFinishing || isDestroyed) return@runOnUiThread
                if (allowed) runCatching { startActivity(confirm) }
                else if (!pending) Notify.cancelUpdateNotifications(app, id, stamp)
                else Toast.makeText(app, "Play 스토어가 열린 뒤 다시 눌러 주세요.", Toast.LENGTH_SHORT).show()
                finish()
            }
        }.start()
    }
}
