package dev.dshinstant.app.update

import android.content.ContentProvider
import android.content.ContentValues
import android.content.Context
import android.database.Cursor
import android.database.MatrixCursor
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.provider.OpenableColumns
import java.io.File
import java.io.FileNotFoundException

/**
 * Minimal, zero-dependency, read-only FileProvider strictly scoped to verified update APKs
 * inside `<cacheDir>/updates/` (Task 11 §2.2).
 *
 * Security invariants:
 * - Registered with `exported="false"` and `grantUriPermissions="true"`.
 * - Serves ONLY single-segment `*.apk` filenames matching `[A-Za-z0-9._-]+.apk` located
 *   directly inside `<cacheDir>/updates/`. Any traversal, subdirectory, symlink, or write
 *   mode is rejected unconditionally.
 */
class UpdateFileProvider : ContentProvider() {
    override fun onCreate(): Boolean = true

    override fun getType(uri: Uri): String? =
        if (resolveSafeApk(uri) != null) APK_MIME_TYPE else null

    override fun query(
        uri: Uri,
        projection: Array<out String>?,
        selection: String?,
        selectionArgs: Array<out String>?,
        sortOrder: String?,
    ): Cursor? {
        val file = resolveSafeApk(uri) ?: return null
        val cols = projection ?: arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE)
        val row = Array<Any?>(cols.size) { index ->
            when (cols[index]) {
                OpenableColumns.DISPLAY_NAME -> file.name
                OpenableColumns.SIZE -> file.length()
                else -> null
            }
        }
        return MatrixCursor(cols, 1).apply { addRow(row) }
    }

    override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
        if (mode != "r") {
            throw SecurityException("UpdateFileProvider is strictly read-only")
        }
        val file = resolveSafeApk(uri) ?: throw FileNotFoundException("Invalid update APK URI")
        if (!file.isFile) throw FileNotFoundException("Update APK not found")
        return ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
    }

    override fun insert(uri: Uri, values: ContentValues?): Uri? =
        throw UnsupportedOperationException("Read-only provider")

    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?): Int =
        throw UnsupportedOperationException("Read-only provider")

    override fun update(
        uri: Uri,
        values: ContentValues?,
        selection: String?,
        selectionArgs: Array<out String>?,
    ): Int = throw UnsupportedOperationException("Read-only provider")

    private fun resolveSafeApk(uri: Uri): File? {
        val ctx = context ?: return null
        val segments = uri.pathSegments
        if (segments.size != 2 || segments[0] != PATH_SEGMENT) return null
        val fileName = segments[1]
        if (!isSafeApkFileName(fileName)) return null
        val updatesDir = updatesDir(ctx).canonicalFile
        val candidate = File(updatesDir, fileName).canonicalFile
        if (candidate.parentFile != updatesDir) return null
        return candidate
    }

    companion object {
        const val APK_MIME_TYPE = "application/vnd.android.package-archive"
        private const val PATH_SEGMENT = "updates"
        private val SAFE_NAME_REGEX = Regex("^[A-Za-z0-9][A-Za-z0-9._-]{0,120}\\.apk$")

        fun authority(context: Context): String = "${context.packageName}.update.fileprovider"

        fun updatesDir(context: Context): File = File(context.cacheDir, PATH_SEGMENT)

        fun isSafeApkFileName(name: String): Boolean =
            SAFE_NAME_REGEX.matches(name) && !name.contains("..")

        fun contentUriFor(context: Context, apkFile: File): Uri {
            val fileName = apkFile.name
            require(isSafeApkFileName(fileName)) { "Unsafe update APK filename: $fileName" }
            return Uri.Builder()
                .scheme("content")
                .authority(authority(context))
                .appendPath(PATH_SEGMENT)
                .appendPath(fileName)
                .build()
        }
    }
}
