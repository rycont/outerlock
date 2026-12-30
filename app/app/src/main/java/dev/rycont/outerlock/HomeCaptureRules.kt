package dev.rycont.outerlock
/** No device effects: validates one explicit current-fix capture before it can fill a home draft. */
internal object HomeCaptureRules {
 fun problem(fine:Boolean,ageMs:Long?,accuracy:Float?,lat:Double?,lon:Double?):String? = when {
  !fine -> "정확한 위치 권한이 필요해요. 대략적인 위치만 허용했다면 설정에서 정확한 위치를 켜 주세요."
  ageMs==null || ageMs<0 || ageMs>30_000 -> "새 위치를 받지 못했어요. 다시 시도해 주세요."
  accuracy==null || !accuracy.isFinite() || accuracy<0 -> "위치 정확도를 확인할 수 없어요. 다시 시도해 주세요."
  lat==null || lon==null || !lat.isFinite() || !lon.isFinite() || lat !in -90.0..90.0 || lon !in -180.0..180.0 -> "위치를 확인하지 못했어요. 다시 시도하거나 직접 입력해 주세요."
  else -> null
 }
}
