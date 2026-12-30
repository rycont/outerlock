package dev.rycont.outerlock

import java.io.File
import java.nio.file.Files
import java.nio.file.LinkOption.NOFOLLOW_LINKS
import java.nio.file.StandardCopyOption.*

/** Maintains the assigned pnpm entrypoints. Not an OS-wide execution sandbox. */
internal class PnpmGuards(private val home: File, private val cache: File = File(home, ".cache")) {
    private val marker = "outerlock-guard"
    private val writes = linkedMapOf<File, ByteArray>()
    private val links = linkedMapOf<File, File>()
    private val expected = linkedMapOf<File,ByteArray>()
    fun verified():Boolean=expected.isNotEmpty()&&expected.all{(f,b)->!Files.isSymbolicLink(f.toPath())&&f.isFile&&f.canExecute()&&f.readBytes().contentEquals(b)}&&links.all{(f,t)->Files.isSymbolicLink(f.toPath())&&Files.readSymbolicLink(f.toPath())==t.toPath()}
    private fun file(path: String) = File(home, path)
    private fun present(f: File) = Files.exists(f.toPath(), NOFOLLOW_LINKS)
    private fun marked(f: File) = !Files.isSymbolicLink(f.toPath()) && f.isFile && f.readText().contains(marker)
    private fun quote(s: String) = "'" + s.replace("'", "'\\''") + "'"

    private fun adapt(text: String): String {
        val selected = quote(File(cache, "outerlock-tools/current/pnpm").path)
        val legacy = quote(File(cache, "outerlock.status").path)
        val original = "$(sed -n 's/^[0-9][0-9]* //p' \"\$HOME/.cache/outerlock.status\" 2>/dev/null)"
        val alreadyAdapted = "$(sed -n 's/^[0-9][0-9]* //p' $legacy 2>/dev/null)"
        val replacement = "$(if [ \"$(sed -n 's/^[0-9][0-9]* //p' $legacy 2>/dev/null)\" = unlocked ]; then printf unlocked; elif [ -r $selected ]; then sed -n 's/^[0-9][0-9]* //p' $selected; else sed -n 's/^[0-9][0-9]* //p' $legacy; fi)"
        if (text.contains(replacement)) return text
        return (if (text.contains(original)) text.replace(original,replacement) else text.replace(alreadyAdapted,replacement))
            .replace("\"\$HOME/.cache/outerlock.status\"",legacy)
    }

    private fun preserveMarked(f: File): Boolean {
        if (!marked(f)) return false
        val old = f.readText()
        val adjusted = adapt(old)
        expected[f]=adjusted.toByteArray()
        if (old != adjusted) writes[f] = adjusted.toByteArray()
        return true
    }

    fun maintain() {
        writes.clear(); links.clear(); expected.clear()
        val block = adapt(file(".local/share/outerlock-guard-block.txt").readText())
        require(block.contains(marker) && block.isNotBlank()) { "missing pnpm guard block" }
        for (name in listOf("pnpm", "pnpx", "pnx", "pn")) {
            val f = file(".local/share/pnpm/bin/$name")
            if (!f.isFile || Files.isSymbolicLink(f.toPath()) || preserveMarked(f)) continue
            val old = f.readText()
            require(old.startsWith("#!") && old.contains('\n')) { "pnpm shim lacks shebang" }
            val split = old.indexOf('\n') + 1
            writes[f] = (old.substring(0, split) + block.trimEnd() + "\n" + old.substring(split)).toByteArray()
        }
        val vd = file(".local/share/vite-plus/bin")
        val vp = file(".local/share/vite-plus/current/bin/vp")
        for (name in listOf("pnpm", "pnpx", "npx", "npm")) {
            links[File(vd, ".outerlock/$name")] = vp
        }
        fun guard(path: String, command: String) {
            val f = file(path)
            if (!present(f) || preserveMarked(f)) return
            writes[f] = ("#!/bin/sh\n" + block.trimEnd() + "\nexec $command \"\$@\"\n").toByteArray()
        }
        for (name in listOf("pnpm", "pnpx")) guard(".local/share/vite-plus/bin/$name", quote(File(vd, ".outerlock/$name").path))
        val node = quote(file("n/bin/node").path)
        guard("n/bin/pnpm", "$node ${quote(file("n/lib/node_modules/corepack/dist/pnpm.js").path)}")
        guard("n/bin/pnpx", "$node ${quote(file("n/lib/node_modules/corepack/dist/pnpx.js").path)}")
        guard("n/bin/pnx", "$node ${quote(file("n/lib/node_modules/pnpm/bin/pnpx.mjs").path)}")
        guard("n/bin/pn", "$node ${quote(file("n/lib/node_modules/pnpm/bin/pnpm.mjs").path)}")
        for ((path, source) in listOf(
            "n/bin/corepack" to "corepack", "n/bin/npx" to "npx", "n/bin/npm" to "npm",
            ".local/share/vite-plus/bin/npx" to "vp-npx", ".local/share/vite-plus/bin/npm" to "vp-npm",
        )) {
            val f = file(path)
            if (!present(f)) continue
            val sourceText = file(".local/share/outerlock-wrappers/$source").readText()
            require(sourceText.contains("exec ${home.path}/")) { "conditional wrapper belongs to a different home" }
            val bytes = adapt(sourceText).toByteArray()
            require(bytes.toString(Charsets.UTF_8).contains(marker)) { "unmarked conditional pnpm wrapper" }
            if (Files.isSymbolicLink(f.toPath()) || !f.readBytes().contentEquals(bytes)) writes[f] = bytes
        }
        // All required source bytes have been read before changing any entrypoint.
        for ((alias, target) in links) {
            Files.createDirectories(alias.parentFile.toPath())
            if (Files.isSymbolicLink(alias.toPath()) && Files.readSymbolicLink(alias.toPath()) == target.toPath()) continue
            val tmp = Files.createTempFile(alias.parentFile.toPath(), ".outerlock-link-", ".tmp")
            try {
                Files.delete(tmp)
                Files.createSymbolicLink(tmp, target.toPath())
                Files.move(tmp, alias.toPath(), ATOMIC_MOVE, REPLACE_EXISTING)
            } finally { Files.deleteIfExists(tmp) }
        }
        for ((f, bytes) in writes) { atomicWrite(f, bytes, executable = true); expected[f]=bytes }
        check(verified()) { "pnpm selected wrapper readback failed" }
    }
}

/** Maintains native submission hooks; never gates Vibe process startup. */
internal class VibeGuards(private val home: File, private val cache: File, private val python: String = "/usr/bin/python3") {
    fun maintain() {
        val installer = File(home, ".local/bin/outerlock-vibe-guard")
        require(installer.isFile && !Files.isSymbolicLink(installer.toPath()) &&
            installer.readText().contains("# outerlock-vibe-submit-maintainer-v2")) { "missing native Vibe hook maintainer" }
        val process = ProcessBuilder(python, installer.path,
            "--home", home.path, "--cache", cache.path).redirectErrorStream(true)
            .start()
        if (!process.waitFor(5, java.util.concurrent.TimeUnit.SECONDS)) {
            process.destroyForcibly()
            error("Vibe hook maintenance timed out")
        }
        val output = process.inputStream.bufferedReader().readText()
        require(process.exitValue() == 0) { "Vibe hook maintenance failed: ${output.take(500)}" }
    }
}
