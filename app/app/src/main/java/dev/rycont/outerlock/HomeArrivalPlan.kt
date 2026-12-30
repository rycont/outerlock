package dev.rycont.outerlock

internal data class HomeFenceConfiguration(
    val id:String,val latitude:Double,val longitude:Double,val radiusMeters:Float,
    val ownerApprovalRef:String,
) {
    init {
        require(id.isNotBlank() && ownerApprovalRef.isNotBlank())
        require(latitude.isFinite() && latitude in -90.0..90.0)
        require(longitude.isFinite() && longitude in -180.0..180.0)
        require(radiusMeters.isFinite() && radiusMeters in 100f..1000f)
    }
}
internal data class HomeArrivalNotice(val eventId:String,val configId:String,val kind:String="enter")
internal object HomeArrivalPlan {
    fun event(config:HomeFenceConfiguration,registeredRequestIds:Set<String>,enteredIds:Set<String>,eventId:String):HomeArrivalNotice? {
        require(eventId.isNotBlank())
        return if(config.id in registeredRequestIds && config.id in enteredIds)HomeArrivalNotice(eventId,config.id)else null
    }
}
