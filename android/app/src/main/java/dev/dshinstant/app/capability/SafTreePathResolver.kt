package dev.dshinstant.app.capability

import java.net.URI
import java.net.URLDecoder

/**
 * Pure resolver that translates Android Storage Access Framework (SAF) tree
 * URIs for local device/SD-card storage into canonical POSIX filesystem paths
 * usable by the Node host, bash, and ripgrep.
 *
 * Cloud-backed providers (Google Drive, OneDrive, etc.) have no local POSIX
 * directory and return `null`.
 */
internal object SafTreePathResolver {
    private const val EXTERNAL_STORAGE_AUTHORITY = "com.android.externalstorage.documents"
    private const val DOWNLOADS_AUTHORITY = "com.android.providers.downloads.documents"
    private val SAFE_VOLUME_ID = Regex("^[A-Za-z0-9._-]+$")

    data class ResolvedTree(
        /** Absolute normalized POSIX path (no trailing slash unless root). */
        val path: String,
        /** True when the folder lives on shared/external storage requiring storage access permission. */
        val isExternalStorage: Boolean,
    )

    fun resolve(
        rawTreeUri: String,
        primaryExternalRoot: String = "/storage/emulated/0",
    ): ResolvedTree? {
        val uri = runCatching { URI(rawTreeUri) }.getOrNull() ?: return null
        if (!"content".equals(uri.scheme, ignoreCase = true)) return null
        val authority = uri.authority?.lowercase() ?: return null
        val rawPath = uri.rawPath ?: return null

        val treeDocId = extractTreeDocumentId(rawPath) ?: return null
        if (treeDocId.contains('\u0000')) return null

        val cleanPrimary = primaryExternalRoot.trimEnd('/').ifEmpty { "/storage/emulated/0" }

        return when (authority) {
            EXTERNAL_STORAGE_AUTHORITY -> resolveExternalStorageDocId(treeDocId, cleanPrimary)
            DOWNLOADS_AUTHORITY -> resolveDownloadsDocId(treeDocId, cleanPrimary)
            else -> null
        }
    }

    private fun extractTreeDocumentId(rawPath: String): String? {
        val segments = rawPath.split('/').filter { it.isNotEmpty() }
        // Expected SAF tree URI shapes:
        //   /tree/<encodedDocId>
        //   /tree/<encodedDocId>/document/<encodedChildDocId>
        if (segments.size < 2 || segments[0] != "tree") return null
        val encoded = if (segments.size >= 4 && segments[2] == "document") {
            segments[3]
        } else {
            segments[1]
        }
        return runCatching { URLDecoder.decode(encoded, Charsets.UTF_8.name()) }.getOrNull()
    }

    private fun resolveExternalStorageDocId(docId: String, primaryRoot: String): ResolvedTree? {
        val colon = docId.indexOf(':')
        if (colon <= 0) return null
        val volume = docId.substring(0, colon)
        val relative = docId.substring(colon + 1)
        val safeRelative = sanitizeRelativePath(relative) ?: return null

        val base = when {
            volume.equals("primary", ignoreCase = true) -> primaryRoot
            volume.equals("home", ignoreCase = true) -> "$primaryRoot/Documents"
            SAFE_VOLUME_ID.matches(volume) && volume != "." && volume != ".." -> "/storage/$volume"
            else -> return null
        }

        val fullPath = if (safeRelative.isEmpty()) base else "$base/$safeRelative"
        return ResolvedTree(path = fullPath, isExternalStorage = true)
    }

    private fun resolveDownloadsDocId(docId: String, primaryRoot: String): ResolvedTree? {
        if (docId.startsWith("raw:")) {
            val rawTarget = docId.removePrefix("raw:")
            val normalized = sanitizeAbsolutePath(rawTarget) ?: return null
            return ResolvedTree(
                path = normalized,
                isExternalStorage = normalized.startsWith("/storage/") || normalized.startsWith("/sdcard"),
            )
        }
        if (docId == "downloads") {
            return ResolvedTree(path = "$primaryRoot/Download", isExternalStorage = true)
        }
        return null
    }

    private fun sanitizeRelativePath(relative: String): String? {
        if (relative.isEmpty()) return ""
        val parts = relative.split('/').filter { it.isNotEmpty() }
        for (part in parts) {
            if (part == "." || part == ".." || part.contains('\\') || part.contains('\u0000')) {
                return null
            }
        }
        return parts.joinToString("/")
    }

    private fun sanitizeAbsolutePath(path: String): String? {
        if (!path.startsWith("/") || path.contains('\\') || path.contains('\u0000')) return null
        val parts = path.split('/').filter { it.isNotEmpty() }
        for (part in parts) {
            if (part == "." || part == "..") return null
        }
        return if (parts.isEmpty()) "/" else "/" + parts.joinToString("/")
    }
}
