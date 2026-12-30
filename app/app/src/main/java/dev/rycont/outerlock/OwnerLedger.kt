package dev.rycont.outerlock

import java.time.Instant
import org.json.JSONObject

internal object OwnerLedger {
    internal fun parse(raw: String): BankSummary {
        val json = JSONObject(raw)
        val rows = json.getJSONArray("entries")
        return BankSummary(json.getLong("balance_seconds"), (0 until rows.length()).map { index ->
            val row = rows.getJSONObject(index)
            BankEntry(row.getLong("delta_seconds"), row.getString("reason"),
                row.getLong("balance_after_seconds"), Instant.parse(row.getString("recorded_at")))
        })
    }
}
