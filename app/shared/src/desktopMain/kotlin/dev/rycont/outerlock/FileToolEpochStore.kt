package dev.rycont.outerlock

import java.io.File
import java.nio.file.Files
import java.nio.file.StandardCopyOption.ATOMIC_MOVE
import java.nio.file.StandardCopyOption.REPLACE_EXISTING
import org.json.JSONObject

internal class FileToolEpochStore(private val directory:File):ToolEpochStore {
    override fun read(tool:String):ToolEpoch? {
        require(tool in setOf("vp","pnpm"))
        val f=File(directory,"$tool.epoch");if(!f.exists())return null
        val j=JSONObject(f.readText());require(j.getInt("schema")==1)
        val phase=j.getString("enrollment");require(phase in setOf("pending","complete"))
        return ToolEpoch(j.getBoolean("blocked"),phase)
    }
    override fun write(tool:String,epoch:ToolEpoch) {
        require(tool in setOf("vp","pnpm"));directory.mkdirs()
        val f=File(directory,"$tool.epoch");val tmp=File(directory,"$tool.epoch.tmp")
        val j=JSONObject().put("schema",1).put("blocked",epoch.blocked).put("enrollment",epoch.enrollment)
        tmp.writeText(j.toString());Files.move(tmp.toPath(),f.toPath(),ATOMIC_MOVE,REPLACE_EXISTING)
        check(read(tool)==epoch)
    }
}
