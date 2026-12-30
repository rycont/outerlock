package dev.rycont.outerlock

import java.io.File
import java.io.FileOutputStream
import java.nio.file.Files
import java.nio.file.StandardCopyOption

/** File system operations behind [DurableBlobStore]; tests replace it to inject failures. */
internal interface BlobFs {
    fun writeSync(f: File, bytes: ByteArray): Boolean      // write + fsync
    fun rename(from: File, to: File): Boolean              // atomic replace
    fun delete(f: File): Boolean
    fun read(f: File): ByteArray?                          // null = absent or unreadable
    fun exists(f: File): Boolean
    fun syncDir(dir: File): Boolean                        // fsync the directory: makes rename/delete survive a crash
}

internal object RealBlobFs : BlobFs {
    override fun writeSync(f: File, bytes: ByteArray) = runCatching { FileOutputStream(f).use { it.write(bytes); it.flush(); it.fd.sync() }; true }.getOrDefault(false)
    override fun rename(from: File, to: File) = runCatching { Files.move(from.toPath(), to.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING); true }.getOrDefault(false)
    override fun delete(f: File) = runCatching { !f.exists() || f.delete() }.getOrDefault(false)
    override fun read(f: File) = runCatching { f.readBytes() }.getOrNull()
    override fun exists(f: File) = f.exists()
    /** fsync of the directory entry. Fail-closed: any error reports false. Unverified on Android here (native test needed). */
    override fun syncDir(dir: File) = runCatching { java.nio.channels.FileChannel.open(dir.toPath(), java.nio.file.StandardOpenOption.READ).use { it.force(true) }; true }.getOrDefault(false)
}

internal enum class BlobState { PRESENT, ABSENT, UNKNOWN }

/**
 * One small blob on disk with NO in-memory cache. A write is temp file + fsync + atomic rename + directory fsync + read back;
 * true only when all of that succeeded, so "true" means it survives a crash or restart. A delete is true only when the file is
 * gone AND the directory fsync succeeded. Every read first does a directory fsync, so a rename or delete left unconfirmed by an
 * earlier failure is never reported as state: if the barrier cannot be confirmed the answer is UNKNOWN (read returns null) and
 * callers fail closed. A leftover temp file is never read.
 */
internal class DurableBlobStore(private val dir: File, name: String, private val fs: BlobFs = RealBlobFs) {
    private val dst = File(dir, name)
    private val tmp = File(dir, "$name.tmp")
    fun state(): BlobState = if (!fs.syncDir(dir)) BlobState.UNKNOWN else if (fs.exists(dst)) BlobState.PRESENT else BlobState.ABSENT
    fun exists(): Boolean = state() == BlobState.PRESENT
    fun read(): ByteArray? = if (!fs.syncDir(dir)) null else fs.read(dst)
    fun write(bytes: ByteArray): Boolean {
        if (!fs.writeSync(tmp, bytes)) { fs.delete(tmp); return false }
        if (!fs.rename(tmp, dst)) { fs.delete(tmp); return false }
        if (!fs.syncDir(dir)) return false
        return fs.read(dst)?.contentEquals(bytes) == true
    }
    /** True only if the file is confirmed absent and that absence is durable. */
    fun delete(): Boolean { fs.delete(dst); fs.delete(tmp); if (!fs.syncDir(dir)) return false; return !fs.exists(dst) }
}
