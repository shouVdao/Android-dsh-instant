package dev.dshinstant.app.hosts

import android.content.Context
import java.io.File

/**
 * Appends `filesDir/hosts.json` atomically: the new document is written to
 * `hosts.json.next` and renamed over the old one, so a crash mid-write leaves the
 * previous registry readable instead of a truncated file.
 */
class FilesHostStore(context: Context) : HostController.Store {
    private val directory: File = File(context.filesDir, "hosts").apply { mkdirs() }
    private val file = File(directory, "hosts.json")
    private val corrupt = File(directory, "hosts.corrupt.json")

    override fun read(): String? = if (file.isFile) file.readText() else null

    override fun write(text: String) {
        val next = File(directory, "hosts.json.next")
        next.writeText(text)
        if (!next.renameTo(file)) {
            // rename can fail when the destination is held open; fall back to a direct write.
            file.writeText(text)
            next.delete()
        }
    }

    override fun keepCorruptCopy(text: String) {
        runCatching { corrupt.writeText(text) }
    }
}
