package dev.rycont.outerlock

import java.io.File
import java.nio.file.Files
import java.nio.file.LinkOption.NOFOLLOW_LINKS
import java.nio.file.StandardCopyOption.ATOMIC_MOVE
import java.nio.file.StandardCopyOption.REPLACE_EXISTING

/** Owns only the known Vite+ bin/vp symlink. Never renames/replaces its ELF.
 * Unknown files are held for reconciliation, not overwritten. */
internal class VpSelectedGuard(private val home:File,private val cache:File) {
    private val entry=File(home,".local/share/vite-plus/bin/vp")
    private val binary=File(home,".local/share/vite-plus/current/bin/vp")
    private val marker="# outerlock-selected-vp-v1"
    private fun quote(s:String)="'"+s.replace("'","'\\''")+"'"
    private fun source():String {
        val selected=quote(File(cache,"outerlock-tools/current/vp").path)
        val global=quote(File(cache,"outerlock.status").path)
        return """#!/bin/sh
$marker
if [ -r $global ]; then
  global_state=${'$'}(sed -n 's/^[0-9][0-9]* //p' $global)
else
  global_state=unknown
fi
# Global safety release wins over stale selected files.
if [ "${'$'}global_state" != unlocked ]; then
  state=${'$'}(sed -n 's/^[0-9][0-9]* //p' $selected 2>/dev/null)
  case "${'$'}state" in unlocked) ;; *) exit 126 ;; esac
fi
exec ${quote(binary.path)} "${'$'}@"
"""
    }
    fun prepare() {
        check(binary.isFile && binary.canExecute()) { "known Vite+ binary unavailable" }
        if(Files.isSymbolicLink(entry.toPath())) {
            check(entry.canonicalFile==binary.canonicalFile) { "unexpected vp link destination" }
        } else {
            check(entry.isFile && entry.readText().startsWith("#!/bin/sh\n$marker\n")) { "vp entry not owned" }
        }
        val tmp=File(entry.parentFile,"vp.outerlock-pending")
        check(!Files.exists(tmp.toPath(),NOFOLLOW_LINKS)) { "unfinished vp guard write" }
        tmp.writeText(source());check(tmp.setExecutable(true,false));check(tmp.readText()==source())
        Files.move(tmp.toPath(),entry.toPath(),ATOMIC_MOVE,REPLACE_EXISTING)
        check(verified())
    }
    fun verified():Boolean = runCatching { !Files.isSymbolicLink(entry.toPath())&&entry.isFile&&entry.canExecute()&&entry.readText()==source()&&binary.isFile&&binary.canExecute() }.getOrDefault(false)
}
