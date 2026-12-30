package dev.rycont.outerlock

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import com.google.android.gms.location.LocationServices
import com.google.android.gms.location.CurrentLocationRequest
import com.google.android.gms.location.Priority
import com.google.android.gms.tasks.CancellationTokenSource
import android.provider.Settings
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.ComponentActivity
import androidx.activity.result.contract.ActivityResultContracts
import java.util.UUID

/** Owner-entered coordinates. Never guesses home or requests location at startup. The look lives in HomeSettingsForm. */
class HomeSettingsActivity:ComponentActivity(),HomeFormActions {
 private val form=HomeFormState()
 private var captureAfterPermission=false
 private var captureToken:CancellationTokenSource?=null
 private val foreground=registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()){
  refresh()
  if(captureAfterPermission){captureAfterPermission=false;if(checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION)==PackageManager.PERMISSION_GRANTED)captureCurrentLocation() else form.captureMessage=HomeCaptureRules.problem(false,null,null,null,null)!!}
 }
 override fun onCreate(savedInstanceState:Bundle?) {
  super.onCreate(savedInstanceState)
  enableEdgeToEdge()
  HomeGeofencing(this).saved()?.let{form.latitude=it.latitude.toString();form.longitude=it.longitude.toString();form.radius=it.radiusMeters.toInt().toString()}
  setContent{OuterlockTheme{HomeSettingsForm(form,this@HomeSettingsActivity)}}
  refresh()
 }
 override fun captureCurrentLocation(){
  if(form.capturing)return
  if(checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION)!=PackageManager.PERMISSION_GRANTED){
   if(checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION)==PackageManager.PERMISSION_GRANTED){form.captureMessage=HomeCaptureRules.problem(false,null,null,null,null)!!;return}
   if(captureAfterPermission)return
   captureAfterPermission=true
   foreground.launch(arrayOf(Manifest.permission.ACCESS_FINE_LOCATION,Manifest.permission.ACCESS_COARSE_LOCATION))
   return
  }
  form.capturing=true;form.captureMessage="새 위치를 최대 15초 동안 확인해요. 집 위치는 아직 바뀌지 않아요."
  val token=CancellationTokenSource();captureToken=token
  val request=CurrentLocationRequest.Builder().setPriority(Priority.PRIORITY_HIGH_ACCURACY).setMaxUpdateAgeMillis(0).setDurationMillis(15_000).build()
  try{LocationServices.getFusedLocationProviderClient(this).getCurrentLocation(request,token.token)
   .addOnSuccessListener { fix ->
    if(captureToken!==token)return@addOnSuccessListener
    val fine=checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION)==PackageManager.PERMISSION_GRANTED
    val problem=HomeCaptureRules.problem(fine,fix?.let{(SystemClock.elapsedRealtimeNanos()-it.elapsedRealtimeNanos)/1_000_000},fix?.takeIf{it.hasAccuracy()}?.accuracy,fix?.latitude,fix?.longitude)
    if(problem!=null)form.captureMessage=problem else if(fix!=null){form.candidateLatitude=fix.latitude;form.candidateLongitude=fix.longitude;form.candidateAccuracy=fix.accuracy;form.captureMessage="정확도와 위치를 확인해 주세요. 아직 저장하지 않았어요."}
   }
   .addOnFailureListener { if(captureToken===token)form.captureMessage="현재 위치를 가져오지 못했어요. 위치 기능을 켜고 다시 시도하거나 직접 입력해 주세요." }
   .addOnCompleteListener { if(captureToken===token){form.capturing=false;captureToken=null} }
  }catch(_:Exception){form.capturing=false;captureToken=null;form.captureMessage="위치를 확인하지 못했어요. 권한과 위치 설정을 확인하거나 직접 입력해 주세요."}
 }
 override fun acceptCapturedLocation(){
  val lat=form.candidateLatitude?:return;val lon=form.candidateLongitude?:return
  form.latitude=lat.toString();form.longitude=lon.toString();dismissCapturedLocation()
  form.captureMessage="현재 위치를 입력했어요. 집 위치와 반경을 확인한 뒤 아래에서 승인 및 저장하세요."
 }
 override fun dismissCapturedLocation(){form.candidateLatitude=null;form.candidateLongitude=null;form.candidateAccuracy=null}
 override fun onStop(){
  super.onStop();captureToken?.cancel();captureToken=null
  if(form.capturing){form.capturing=false;form.captureMessage="위치 확인을 중단했어요. 다시 시도해 주세요."}
 }
 override fun requestFineLocation(){foreground.launch(arrayOf(Manifest.permission.ACCESS_FINE_LOCATION,Manifest.permission.ACCESS_COARSE_LOCATION))}
 override fun openLocationSettings(){startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,Uri.parse("package:$packageName")))}
 override fun saveHome()=save()
 override fun close()=finish()
 override fun onResume(){super.onResume();refresh()}
 private fun refresh(){
  val fine=checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION)==PackageManager.PERMISSION_GRANTED
  val background=Build.VERSION.SDK_INT<29||checkSelfPermission(Manifest.permission.ACCESS_BACKGROUND_LOCATION)==PackageManager.PERMISSION_GRANTED
  form.status=when{
   !fine->"정확한 위치 권한이 필요합니다."
   !background->"앱 설정 > 권한 > 위치 > 항상 허용이 필요합니다."
   else->HomeGeofencing(this).registrationStatus()}
 }
 private fun save(){
  val config=runCatching{HomeFenceConfiguration(UUID.randomUUID().toString(),form.latitude.toDouble(),form.longitude.toDouble(),form.radius.toFloat(),"owner-confirmed-in-app-"+System.currentTimeMillis())}.getOrElse{form.status="위도, 경도와 100~1000m 반경을 확인하세요.";return}
  if(checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION)!=PackageManager.PERMISSION_GRANTED || (Build.VERSION.SDK_INT>=29&&checkSelfPermission(Manifest.permission.ACCESS_BACKGROUND_LOCATION)!=PackageManager.PERMISSION_GRANTED)){refresh();return}
  runCatching{HomeGeofencing(this).register(config){registered->form.status=if(registered)"집 위치 등록됨. 실제 도착 감지는 아직 기기 검증이 필요합니다." else "등록 결과를 확인하지 못했습니다. 다시 확인하세요."}}
   .onFailure{form.status="위치 등록 실패. 권한과 Google Play 서비스를 확인하세요."}
 }
}
