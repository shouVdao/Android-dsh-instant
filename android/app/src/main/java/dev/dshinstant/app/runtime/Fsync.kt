package dev.dshinstant.app.runtime

import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import java.io.File

/**
 * Durability helpers for the atomic swap.
 *
 * Renaming a directory is atomic on the same filesystem, but the rename itself is
 * only metadata: without an fsync of the containing directory a power loss can
 * leave the new tree invisible while the old one is gone. Every fsync here is best
 * effort — a filesystem that refuses the call must not fail the install, it only
 * weakens the crash guarantee.
 */
internal object Fsync {
    /** fsync [file], or its containing directory when it is a directory. */
    fun sync(file: File) {
        try {
            val descriptor = Os.open(file.absolutePath, OsConstants.O_RDONLY, 0)
            try {
                Os.fsync(descriptor)
            } finally {
                Os.close(descriptor)
            }
        } catch (_: ErrnoException) {
            // Not every Android filesystem supports directory fsync; the rename is still atomic.
        } catch (_: SecurityException) {
            // Same: durability is best effort here.
        }
    }
}
