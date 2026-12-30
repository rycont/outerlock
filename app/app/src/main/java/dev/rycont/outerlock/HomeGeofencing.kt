package dev.rycont.outerlock

import android.Manifest
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.SystemClock
import com.google.android.gms.location.Geofence
import com.google.android.gms.location.GeofencingEvent
import com.google.android.gms.location.GeofencingRequest
import com.google.android.gms.location.LocationServices
import org.json.JSONObject

/** Explicit approved config only. No address inference or background prompt. */
internal class HomeGeofencing(private val context:Context) {
    private val prefs=context.getSharedPreferences("outerlock-home",Context.MODE_PRIVATE)
    private val client=LocationServices.getGeofencingClient(context)
    private fun pending():PendingIntent = PendingIntent.getBroadcast(context,4812,
        Intent(context,HomeArrivalReceiver::class.java).setAction(ACTION),
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE)
    fun saved():HomeFenceConfiguration? = runCatching {
        val j=prefs.getString("registered",null)?.let(::JSONObject)?:return null
        HomeFenceConfiguration(j.getString("id"),j.getDouble("latitude"),j.getDouble("longitude"),j.getDouble("radiusMeters").toFloat(),j.getString("ownerApprovalRef"))
    }.getOrNull()
    fun registrationStatus():String = if(prefs.contains("pending")) "위치 등록 결과가 미확인 상태입니다. 다시 등록하세요." else if(saved()!=null) "집 위치가 등록되어 있습니다." else "집 위치가 등록되지 않았습니다."
    fun reregister() {
        val config=saved()?:return
        runCatching{register(config){}}
    }
    fun register(config:HomeFenceConfiguration,onDone:(Boolean)->Unit) {
        check(context.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION)==PackageManager.PERMISSION_GRANTED)
        if(Build.VERSION.SDK_INT>=29)check(context.checkSelfPermission(Manifest.permission.ACCESS_BACKGROUND_LOCATION)==PackageManager.PERMISSION_GRANTED)
        val saved=JSONObject().put("id",config.id).put("latitude",config.latitude).put("longitude",config.longitude)
            .put("radiusMeters",config.radiusMeters).put("ownerApprovalRef",config.ownerApprovalRef).toString()
        synchronized(registrationLock) { check(prefs.edit().putString("pending",saved).commit()) }
        val fence=Geofence.Builder().setRequestId(config.id).setCircularRegion(config.latitude,config.longitude,config.radiusMeters)
            .setTransitionTypes(Geofence.GEOFENCE_TRANSITION_ENTER).setExpirationDuration(Geofence.NEVER_EXPIRE).build()
        val request=GeofencingRequest.Builder().setInitialTrigger(0).addGeofence(fence).build()
        client.addGeofences(request,pending()).addOnSuccessListener {
            // Late completion of a superseded registration cannot approve or
            // clear the newer pending configuration.
            val ok=synchronized(registrationLock) {
                if(prefs.getString("pending",null)!=saved) false
                else prefs.edit().putString("registered",saved).remove("pending").commit()
            }
            onDone(ok)
        }.addOnFailureListener { onDone(false) }
    }
    fun accept(intent:Intent):Boolean {
        if(intent.action!=ACTION)return false
        val event=GeofencingEvent.fromIntent(intent)?:return false
        if(event.hasError()||event.geofenceTransition!=Geofence.GEOFENCE_TRANSITION_ENTER)return false
        // If registration outcome was lost, do not manufacture authority.
        val saved=prefs.getString("registered",null)?.let(::JSONObject)?:return false
        if(!prefs.getString("pending",null).isNullOrBlank())return false
        val id=saved.getString("id")
        if(event.triggeringGeofences?.none{it.requestId==id}!=false)return false
        check(saved.getString("ownerApprovalRef").isNotBlank())
        // Actual ENTER only; no initial-trigger on boot, registration, or while already home.
        // A fix older than 30 minutes is not an arrival.
        val fix=event.triggeringLocation ?: return false
        val age=(SystemClock.elapsedRealtimeNanos()-fix.elapsedRealtimeNanos)/1_000_000L
        if(age !in 0..30*60_000L)return false
        return true
    }
    companion object { private val registrationLock=Any(); const val ACTION="dev.rycont.outerlock.HOME_ENTER" }
}
