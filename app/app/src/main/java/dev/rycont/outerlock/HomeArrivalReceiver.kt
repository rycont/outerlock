package dev.rycont.outerlock

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** Arriving home turns social mode off with one owner call. Nothing about the phone or its location is sent. */
internal class HomeArrivalReceiver:BroadcastReceiver() {
    override fun onReceive(context:Context,intent:Intent) {
        val app=context.applicationContext
        if(!runCatching { HomeGeofencing(app).accept(intent) }.getOrDefault(false)) return
        val pending=goAsync()
        Thread {
            try {
                val result=OwnerSession.get(app).api.socialOff()
                android.util.Log.i("OuterlockHome","social off on arrival: $result")
                if(result!=OwnerResult.OK) Prefs.setLastResult(app,"집 도착: 사회적 상황 모드를 끄지 못했어요 ($result)")
            } finally { pending.finish() }
        }.start()
    }
}
