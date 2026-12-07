package dev.dshinstant.app.capability

import android.content.Context
import android.net.Uri
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.time.Instant
import java.util.UUID

/**
 * Controlled temp copies for SAF picks and external shares.
 *
 * Nothing outside `filesDir` is ever exposed to JS: pick results point at
 * app-private copies, and share staging lives in `filesDir/incoming-shares/`.
 */
internal class StagedFiles(private val context: Context) {

    fun pickDocument(
        rawUri: String,
        displayName: String?,
        declaredMime: String?,
        maxBytes: Long,
    ): JSONObject {
        cleanupExpired()
        val uri = parseUri(rawUri)
        val name = sanitizeFileName(displayName)
        val mimeType = sanitizeMimeType(declaredMime)
        val target = copyUriBounded(
            uri = uri,
            directory = File(CapabilityContract.socketDir(context), CapabilityContract.PICKED_DIR),
            fileName = name,
            maxBytes = maxBytes,
        )
        return JSONObject()
            .put("name", name)
            .put("mimeType", mimeType)
            .put("size", target.length())
            .put("path", target.absolutePath)
    }

    fun pickDirectory(
        rawUri: String,
        displayName: String?,
        persisted: Boolean,
        resolvedPath: String? = null,
    ): JSONObject {
        cleanupExpired()
        val uri = parseUri(rawUri)
        val name = sanitizeFileName(displayName)
        val directory = File(
            File(CapabilityContract.socketDir(context), CapabilityContract.PICKED_DIR),
            UUID.randomUUID().toString(),
        )
        if (!directory.mkdirs() && !directory.isDirectory) {
            throw CapabilityException(CapabilityContract.ERROR_UNAVAILABLE, "cannot create pick storage")
        }
        val normalizedPath = resolvedPath?.takeIf { it.startsWith("/") && !it.contains('\u0000') }
        File(directory, "record.json").writeText(
            JSONObject()
                .put("treeUri", uri.toString())
                .put("name", name)
                .put("persisted", persisted)
                .apply { if (normalizedPath != null) put("path", normalizedPath) }
                .put("createdAt", System.currentTimeMillis())
                .toString(),
        )
        return JSONObject()
            .put("name", name)
            .put("treeUri", uri.toString())
            .put("persisted", persisted)
            .apply { if (normalizedPath != null) put("path", normalizedPath) }
    }

    fun stageShare(uri: Uri, declaredMime: String?): JSONObject? {
        val displayName = queryDisplayName(uri)
        val name = sanitizeFileName(displayName)
        val directory = File(
            File(CapabilityContract.socketDir(context), CapabilityContract.SHARES_DIR),
            UUID.randomUUID().toString(),
        )
        val target = copyUriBounded(
            uri = uri,
            directory = directory,
            fileName = name,
            maxBytes = CapabilityContract.MAX_INCOMING_SHARE_BYTES,
        )
        return JSONObject()
            .put("name", name)
            .put("mimeType", sanitizeMimeType(declaredMime ?: queryMimeType(uri)))
            .put("size", target.length())
            .put("path", target.absolutePath)
            .put("receivedAt", Instant.now().toString())
    }

    fun buildSharePayload(
        files: List<JSONObject>,
        rawText: String?,
        providerPackages: List<String>,
    ): JSONObject {
        val array = JSONArray()
        files.forEach { array.put(it) }
        val providers = JSONArray()
        providerPackages.distinct().forEach { providers.put(it) }
        val text = CapabilityJson.sanitize(rawText, CapabilityContract.MAX_SHARE_TEXT_CHARS)
            .takeIf { it.isNotEmpty() }
        return JSONObject().apply {
            put("files", array)
            put("receivedAt", Instant.now().toString())
            put("providerPackages", providers)
            if (text != null) put("text", text)
        }
    }

    fun cleanupExpired() {
        val cutoff = System.currentTimeMillis() - CapabilityContract.STAGED_TTL_MS
        deleteOlderThan(File(CapabilityContract.socketDir(context), CapabilityContract.SHARES_DIR), cutoff)
        deleteOlderThan(File(CapabilityContract.socketDir(context), CapabilityContract.PICKED_DIR), cutoff)
    }

    fun purgeIncomingShares() {
        File(CapabilityContract.socketDir(context), CapabilityContract.SHARES_DIR).deleteRecursively()
    }

    private fun copyUriBounded(
        uri: Uri,
        directory: File,
        fileName: String,
        maxBytes: Long,
    ): File {
        if (maxBytes <= 0L) throw invalidParams("maxBytes must be positive")
        if (!directory.mkdirs() && !directory.isDirectory) {
            throw CapabilityException(CapabilityContract.ERROR_UNAVAILABLE, "cannot create import storage")
        }
        val target = File(directory, fileName)
        val input = try {
            context.contentResolver.openInputStream(uri)
        } catch (error: SecurityException) {
            throw CapabilityException(CapabilityContract.ERROR_INVALID_URI, "URI is not readable")
        } ?: throw CapabilityException(CapabilityContract.ERROR_INVALID_URI, "URI is not readable")
        input.use { stream ->
            try {
                FileOutputStream(target).use { output ->
                    copyBounded(stream, output, maxBytes)
                }
            } catch (error: IOException) {
                target.delete()
                directory.deleteRecursively()
                throw CapabilityException(CapabilityContract.ERROR_PAYLOAD_TOO_LARGE, "file exceeds the allowed size")
            } catch (error: SecurityException) {
                target.delete()
                directory.deleteRecursively()
                throw CapabilityException(CapabilityContract.ERROR_INVALID_URI, "URI is not readable")
            }
        }
        return target
    }

    private fun copyBounded(input: InputStream, output: FileOutputStream, maxBytes: Long): Long {
        val buffer = ByteArray(64 * 1024)
        var total = 0L
        while (true) {
            val read = input.read(buffer)
            if (read < 0) break
            if (read == 0) continue
            total += read
            if (total > maxBytes) throw IOException("stream exceeds maxBytes")
            output.write(buffer, 0, read)
        }
        output.flush()
        return total
    }

    private fun parseUri(raw: String): Uri {
        val uri = try {
            Uri.parse(raw)
        } catch (error: RuntimeException) {
            throw CapabilityException(CapabilityContract.ERROR_INVALID_URI, "invalid URI")
        }
        if (uri.scheme != "content") {
            throw CapabilityException(CapabilityContract.ERROR_INVALID_URI, "only content URIs are accepted")
        }
        return uri
    }

    private fun queryDisplayName(uri: Uri): String? = try {
        context.contentResolver.query(uri, arrayOf(android.provider.OpenableColumns.DISPLAY_NAME), null, null, null)
            ?.use { cursor ->
                if (cursor.moveToFirst()) cursor.getString(0) else null
            }
    } catch (error: RuntimeException) {
        null
    }

    private fun queryMimeType(uri: Uri): String? = try {
        context.contentResolver.getType(uri)
    } catch (error: RuntimeException) {
        null
    }

    private fun sanitizeFileName(raw: String?): String {
        val base = raw
            ?.substringAfterLast('/')
            ?.substringAfterLast('\\')
            ?.trim()
            .orEmpty()
        val cleaned = base
            .filter { character ->
                !character.isISOControl() && character != '\u0000' && character != ':' && character != '*'
            }
            .take(120)
            .trim('.', ' ')
        return if (cleaned.isEmpty()) "document" else cleaned
    }

    private fun sanitizeMimeType(raw: String?): String {
        val value = raw?.trim().orEmpty()
        if (value.isEmpty() || value.length > 127) return "application/octet-stream"
        if (!value.matches(Regex("[A-Za-z0-9][A-Za-z0-9!#\$&^_.+-]*/[A-Za-z0-9][A-Za-z0-9!#\$&^_.+-]*"))) {
            return "application/octet-stream"
        }
        return value
    }

    private fun deleteOlderThan(directory: File, cutoff: Long) {
        val children = directory.listFiles() ?: return
        for (child in children) {
            if (child.lastModified() < cutoff) {
                runCatching { child.deleteRecursively() }
            }
        }
    }
}
