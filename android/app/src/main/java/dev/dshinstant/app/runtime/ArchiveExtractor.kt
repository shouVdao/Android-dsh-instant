package dev.dshinstant.app.runtime

import java.io.BufferedInputStream
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.security.MessageDigest
import java.util.zip.ZipInputStream

/**
 * Pure-JVM extraction of the packaged runtime archive.
 *
 * Kept free of Android types on purpose: `:app:testArm64DebugUnitTest` runs it on
 * the desktop JVM against archives built in the test itself, which is how the
 * zip-slip guard, the per-entry digests and the tree digest are covered without
 * a device.
 */
internal object ArchiveExtractor {
    /** Bytes copied per read/write round trip. */
    private const val COPY_BUFFER_BYTES = 64 * 1024

    /** Progress is reported at most once per this many extracted bytes. */
    private const val PROGRESS_BYTES = 4L * 1024L * 1024L

    /** Refuse an archive whose uncompressed size exceeds this, so a crafted asset cannot fill the disk. */
    const val MAX_TOTAL_BYTES = 512L * 1024L * 1024L

    /**
     * Result of one extraction.
     * @property files every extracted entry with its digest and size, keyed by zip name.
     * @property totalBytes sum of all written entry sizes.
     */
    data class TreeExtraction(val files: Map<String, RuntimeManifest.FileRecord>, val totalBytes: Long)

    /** Receives coarse extraction progress. */
    fun interface Progress {
        /**
         * @param bytesWritten bytes written so far.
         * @param entries entries written so far.
         */
        fun onProgress(bytesWritten: Long, entries: Int)
    }

    /**
     * Extract [zip] into [destination].
     *
     * The destination is created if needed but never trusted: each entry's parent
     * must resolve inside it, and an entry that escapes aborts the whole
     * extraction, because the archive is replaced by a freshly extracted staging
     * tree and a partial write must never look like a success.
     *
     * @param zip stream positioned at the start of the archive.
     * @param destination empty directory to extract into.
     * @param progress optional progress sink.
     * @returns digests of everything written.
     * @throws IOException when the archive is truncated or an entry is unsafe.
     */
    fun extract(zip: InputStream, destination: File, progress: Progress? = null): TreeExtraction {
        require(destination.isDirectory || destination.mkdirs()) { "cannot create extraction directory" }
        val root = destination.canonicalFile
        val files = LinkedHashMap<String, RuntimeManifest.FileRecord>()
        var totalBytes = 0L
        var lastReportedBytes = 0L
        var entries = 0

        ZipInputStream(BufferedInputStream(zip, COPY_BUFFER_BYTES)).use { stream ->
            while (true) {
                val entry = stream.nextEntry ?: break
                val name = entry.name
                if (entry.isDirectory) {
                    stream.closeEntry()
                    continue
                }
                if (!isSafeEntryName(name)) throw IOException("archive entry escapes the runtime directory: $name")
                val target = File(root, name)
                if (!target.canonicalPath.startsWith(root.path + File.separator)) {
                    throw IOException("archive entry escapes the runtime directory: $name")
                }
                target.parentFile?.mkdirs()
                val digest = MessageDigest.getInstance("SHA-256")
                var size = 0L
                target.outputStream().use { output ->
                    val buffer = ByteArray(COPY_BUFFER_BYTES)
                    while (true) {
                        val read = stream.read(buffer)
                        if (read <= 0) break
                        digest.update(buffer, 0, read)
                        output.write(buffer, 0, read)
                        size += read
                        totalBytes += read
                        if (totalBytes > MAX_TOTAL_BYTES) throw IOException("archive expands past $MAX_TOTAL_BYTES bytes")
                        if (totalBytes - lastReportedBytes >= PROGRESS_BYTES) {
                            lastReportedBytes = totalBytes
                            progress?.onProgress(totalBytes, entries)
                        }
                    }
                }
                val checksum = hex(digest.digest())
                files[name] = RuntimeManifest.FileRecord(checksum, size)
                entries += 1
                stream.closeEntry()
            }
        }
        progress?.onProgress(totalBytes, entries)
        return TreeExtraction(files, totalBytes)
    }

    /**
     * Whether a zip entry name may be written under the extraction root.
     * @param name entry name exactly as stored in the archive.
     */
    fun isSafeEntryName(name: String): Boolean {
        if (name.isEmpty() || name.length > 4096) return false
        if (name.startsWith("/") || name.startsWith("\\")) return false
        if (name.contains('\\')) return false
        if (name.contains('\u0000')) return false
        if (Regex("^[A-Za-z]:").containsMatchIn(name)) return false
        val segments = name.split('/')
        return segments.none { it == ".." || it.isEmpty() }
    }

    /**
     * Digest over the sorted entries, matching the `sha256` the packer writes into
     * `runtime-manifest.json`: every line is `name\0size\0sha256\n`, and the
     * manifest itself is excluded because it cannot describe its own digest.
     * @param files entry records keyed by name.
     */
    fun treeDigest(files: Map<String, RuntimeManifest.FileRecord>): String {
        val digest = MessageDigest.getInstance("SHA-256")
        files.keys.sorted().forEach { name ->
            if (name == RuntimeManifest.FILE_NAME) return@forEach
            val record = files.getValue(name)
            digest.update("$name\u0000${record.bytes}\u0000${record.sha256}\n".toByteArray(Charsets.UTF_8))
        }
        return hex(digest.digest())
    }

    /** Lowercase hex of a digest. */
    private fun hex(bytes: ByteArray): String = bytes.joinToString("") { byte -> "%02x".format(byte.toInt() and 0xFF) }
}
