package dev.rycont.outerlock

import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.nio.file.Files
import java.nio.file.StandardCopyOption.ATOMIC_MOVE

/** Preparation runs under the owning enforcer lock, before either new reaper is
 * constructed. Original journal is retained. A crash before rename leaves no
 * active generation; a crash after rename can verify/reuse the exact snapshot. */
internal class ReaperJournalMigration(private val legacy:File,private val destination:File,private val existingLockEnrolled:()->Boolean={false}) {
    fun prepare():Map<String,File> {
        val original=legacy.takeIf{it.exists()}?.readText()
        val marker=JSONObject().put("schema",1).put("legacy",original?:JSONObject.NULL).toString()
        if(destination.exists()) {
            check(File(destination,"migration.json").readText()==marker) { "legacy journal changed after migration; reconcile under owner lock" }
            return files(destination)
        }
        val pending=File(destination.parentFile,destination.name+".pending")
        check(!pending.exists()) { "incomplete migration requires source reconciliation" }
        pending.mkdirs()
        val source=original?.let { JSONObject(it) }
        if(source!=null) {
            require(source.getInt("schema")==4)
            val targets=source.getJSONArray("targets")
            for(i in 0 until targets.length())require(targets.getJSONObject(i).getString("name").substringBefore("(") in setOf("vp","pnpm"))
        }
        files(pending).forEach { (tool,file) ->
            val j=source?.let { JSONObject(it.toString()) }?:JSONObject().put("schema",4).put("boot","").put("notified",false).put("due",-1)
            val selected=JSONArray()
            source?.getJSONArray("targets")?.let { all -> for(i in 0 until all.length()) { val t=all.getJSONObject(i);if(t.getString("name").substringBefore("(")==tool)selected.put(t) } }
            j.put("targets",selected)
            file.writeText(j.toString());check(JSONObject(file.readText()).toString()==j.toString())
            // Legacy already enrolled this lock cycle, even if a role has no
            // remaining identities. Never start a new scan after cutover.
            if(source!=null || existingLockEnrolled()) FileToolEpochStore(pending).write(tool,ToolEpoch(true,"complete"))
        }
        File(pending,"migration.json").writeText(marker)
        check(legacy.takeIf{it.exists()}?.readText()==original) { "legacy changed during migration" }
        Files.move(pending.toPath(),destination.toPath(),ATOMIC_MOVE)
        return files(destination)
    }
    private fun files(root:File)=setOf("vp","pnpm").associateWith { File(root,"$it.pending") }
}
