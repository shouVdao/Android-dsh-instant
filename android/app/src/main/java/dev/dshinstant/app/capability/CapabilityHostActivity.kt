package dev.dshinstant.app.capability

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.OpenableColumns
import android.provider.Settings
import android.util.Log
import org.json.JSONObject
import java.io.File
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ExecutionException
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

/**
 * Transparent, no-UI activity that owns user-interaction requests. Must be
 * hosted inside MainActivity's task (LEAD TODO in task-08 notes).
 *
 * Only one interactive request may be open at a time; additional requests fail
 * with UNAVAILABLE instead of stacking system pickers. Cancellation completes
 * the pending future and closes the picker where the platform allows it.
 */
class CapabilityHostActivity : Activity(), CapabilityUiBridge {
    private val lock = Any()
    private var activeRequestId = -1
    private var activeKind = KIND_NONE
    private var pending: CompletableFuture<JSONObject>? = null
    private var pendingPickedDirectory: JSONObject? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        CapabilityRuntime.ensureStarted(applicationContext)
        CapabilityRuntime.attachUiBridge(this)
    }

    override fun onDestroy() {
        CapabilityRuntime.attachUiBridge(null)
        val future: CompletableFuture<JSONObject>?
        synchronized(lock) {
            future = pending
            pending = null
            pendingPickedDirectory = null
            activeRequestId = -1
            activeKind = KIND_NONE
        }
        future?.completeExceptionally(
            CapabilityException(CapabilityContract.ERROR_UNAVAILABLE, "UI is closing"),
        )
        super.onDestroy()
    }

    override fun pickDocument(
        mimeTypes: Array<String>,
        maxBytes: Long,
        timeoutMs: Long,
        requestId: Int,
    ): JSONObject {
        val future = begin(KIND_PICK_DOCUMENT, requestId)
        runOnUiThread {
            try {
                val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                    type = mimeTypes.firstOrNull { it != "*/*" } ?: "*/*"
                    if (mimeTypes.isNotEmpty() && mimeTypes.first() != "*/*") {
                        putExtra(Intent.EXTRA_MIME_TYPES, mimeTypes)
                    }
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                }
                startActivityForResult(intent, REQUEST_PICK_DOCUMENT)
            } catch (error: RuntimeException) {
                failPending(future, CapabilityContract.ERROR_UNAVAILABLE, "document picker is unavailable")
            }
        }
        return await(future, timeoutMs, KIND_PICK_DOCUMENT)
    }

    override fun pickDirectory(timeoutMs: Long, requestId: Int): JSONObject {
        val future = begin(KIND_PICK_DIRECTORY, requestId)
        runOnUiThread {
            try {
                val intent = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).apply {
                    addFlags(
                        Intent.FLAG_GRANT_READ_URI_PERMISSION or
                            Intent.FLAG_GRANT_WRITE_URI_PERMISSION or
                            Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION,
                    )
                }
                startActivityForResult(intent, REQUEST_PICK_DIRECTORY)
            } catch (error: RuntimeException) {
                failPending(future, CapabilityContract.ERROR_UNAVAILABLE, "directory picker is unavailable")
            }
        }
        return await(future, timeoutMs, KIND_PICK_DIRECTORY)
    }

    override fun scanQr(
        formats: Array<String>,
        prompt: String?,
        timeoutMs: Long,
        requestId: Int,
    ): JSONObject {
        val future = begin(KIND_SCAN_QR, requestId)
        runOnUiThread {
            try {
                val intent = Intent(this, QrScannerActivity::class.java).apply {
                    action = QrScannerActivity.ACTION_SCAN_QR
                    putExtra(QrScannerActivity.EXTRA_TIMEOUT_MS, timeoutMs)
                    prompt?.let { putExtra(QrScannerActivity.EXTRA_PROMPT, it) }
                }
                startActivityForResult(intent, REQUEST_SCAN_QR)
            } catch (error: RuntimeException) {
                failPending(future, CapabilityContract.ERROR_UNAVAILABLE, "scanner is unavailable")
            }
        }
        return await(future, timeoutMs + 3_000L, KIND_SCAN_QR)
    }

    override fun cancel(requestId: Int) {
        val future: CompletableFuture<JSONObject>?
        val kind: Int
        synchronized(lock) {
            if (activeRequestId != requestId) return
            future = pending
            kind = activeKind
            pending = null
            pendingPickedDirectory = null
            activeRequestId = -1
            activeKind = KIND_NONE
        }
        future?.completeExceptionally(
            CapabilityException(CapabilityContract.ERROR_USER_CANCELLED, "request cancelled"),
        )
        if (kind != KIND_NONE) {
            runOnUiThread { finishActivity(requestCode(kind)) }
        }
        closeAfterRequest()
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == REQUEST_ALL_FILES_ACCESS) {
            completePendingDirectoryAfterStorageGrant()
            return
        }
        val future: CompletableFuture<JSONObject>?
        synchronized(lock) {
            future = pending
            if (requestCode != REQUEST_PICK_DIRECTORY) {
                pending = null
                pendingPickedDirectory = null
                activeRequestId = -1
                activeKind = KIND_NONE
            }
        }
        if (future == null || future.isDone) return
        try {
            if (resultCode != RESULT_OK) {
                clearPending()
                val errorCode = data?.getStringExtra(CapabilityContract.EXTRA_ERROR_CODE)
                throw CapabilityException(
                    normalizeErrorCode(errorCode),
                    "user did not complete the request",
                )
            }
            if (requestCode == REQUEST_PICK_DIRECTORY) {
                handleDirectoryPickResult(data, future)
                return
            }
            val result = when (requestCode) {
                REQUEST_PICK_DOCUMENT -> documentResult(data)
                REQUEST_SCAN_QR -> scanResult(data)
                else -> throw CapabilityException(
                    CapabilityContract.ERROR_UNAVAILABLE,
                    "unknown picker result",
                )
            }
            future.complete(result)
            closeAfterRequest()
        } catch (error: CapabilityException) {
            clearPending()
            future.completeExceptionally(error)
            closeAfterRequest()
        } catch (error: RuntimeException) {
            clearPending()
            future.completeExceptionally(
                CapabilityException(CapabilityContract.ERROR_UNAVAILABLE, "picker result is invalid"),
            )
            closeAfterRequest()
        }
    }

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray,
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == REQUEST_LEGACY_STORAGE_PERMISSION) {
            completePendingDirectoryAfterStorageGrant()
        }
    }

    private fun documentResult(data: Intent?): JSONObject {
        val uri = data?.data ?: throw cancelled()
        try {
            contentResolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
        } catch (error: SecurityException) {
            // The provider may not offer persistable grants; the copy happens
            // while the activity result grant is still live.
        }
        val name = queryDisplayName(uri)
        return JSONObject()
            .put("uri", uri.toString())
            .put("name", name ?: "document")
            .put("mimeType", contentResolver.getType(uri) ?: "application/octet-stream")
    }

    private fun handleDirectoryPickResult(data: Intent?, future: CompletableFuture<JSONObject>) {
        val uri = data?.data ?: throw cancelled()
        try {
            contentResolver.takePersistableUriPermission(
                uri,
                Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION,
            )
        } catch (error: SecurityException) {
            try {
                contentResolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
            } catch (_: SecurityException) {
                // Non-persistable trees still work for the current session.
            }
        }
        val segment = uri.lastPathSegment.orEmpty()
        val name = segment.substringAfterLast(':').ifBlank { segment }.ifBlank { "Directory" }
        val primaryRoot = runCatching { Environment.getExternalStorageDirectory().absolutePath }
            .getOrDefault("/storage/emulated/0")
        val resolved = SafTreePathResolver.resolve(uri.toString(), primaryRoot)
        val payload = JSONObject()
            .put("uri", uri.toString())
            .put("name", name)
            .apply { if (resolved != null) put("path", resolved.path) }

        if (resolved != null && resolved.isExternalStorage && !hasExternalStoragePosixAccess(resolved.path)) {
            synchronized(lock) { pendingPickedDirectory = payload }
            requestExternalStoragePosixAccess(future)
            return
        }

        clearPending()
        future.complete(payload)
        closeAfterRequest()
    }

    private fun hasExternalStoragePosixAccess(path: String): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            return Environment.isExternalStorageManager()
        }
        val readGranted = checkSelfPermission(Manifest.permission.READ_EXTERNAL_STORAGE) == PackageManager.PERMISSION_GRANTED
        val writeGranted = checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE) == PackageManager.PERMISSION_GRANTED
        if (readGranted && writeGranted) return true
        val dir = File(path)
        return dir.isDirectory && dir.canRead()
    }

    private fun requestExternalStoragePosixAccess(future: CompletableFuture<JSONObject>) {
        runOnUiThread {
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    val appSettings = Intent(
                        Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
                        Uri.parse("package:$packageName"),
                    )
                    if (appSettings.resolveActivity(packageManager) != null) {
                        startActivityForResult(appSettings, REQUEST_ALL_FILES_ACCESS)
                    } else {
                        startActivityForResult(
                            Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION),
                            REQUEST_ALL_FILES_ACCESS,
                        )
                    }
                } else {
                    requestPermissions(
                        arrayOf(
                            Manifest.permission.READ_EXTERNAL_STORAGE,
                            Manifest.permission.WRITE_EXTERNAL_STORAGE,
                        ),
                        REQUEST_LEGACY_STORAGE_PERMISSION,
                    )
                }
            } catch (error: RuntimeException) {
                failPending(
                    future,
                    CapabilityContract.ERROR_PERMISSION_DENIED,
                    "无法打开存储权限设置页，请在系统设置中授予“所有文件访问权限”后重试",
                )
                closeAfterRequest()
            }
        }
    }

    private fun completePendingDirectoryAfterStorageGrant() {
        val future: CompletableFuture<JSONObject>?
        val payload: JSONObject?
        synchronized(lock) {
            future = pending
            payload = pendingPickedDirectory
            pending = null
            pendingPickedDirectory = null
            activeRequestId = -1
            activeKind = KIND_NONE
        }
        if (future == null || future.isDone) return
        val picked = payload
        val resolvedPath = picked?.optString("path").orEmpty()
        if (picked != null && resolvedPath.isNotEmpty() && hasExternalStoragePosixAccess(resolvedPath)) {
            future.complete(picked)
        } else {
            future.completeExceptionally(
                CapabilityException(
                    CapabilityContract.ERROR_PERMISSION_DENIED,
                    "需要授予“所有文件访问权限”才能将公共存储文件夹用作工作区，请开启权限后重试",
                ),
            )
        }
        closeAfterRequest()
    }

    private fun clearPending() {
        synchronized(lock) {
            pending = null
            pendingPickedDirectory = null
            activeRequestId = -1
            activeKind = KIND_NONE
        }
    }

    private fun scanResult(data: Intent?): JSONObject {
        val text = data?.getStringExtra(QrScannerActivity.EXTRA_TEXT)
            ?: throw cancelled()
        if (text.isBlank()) throw cancelled()
        return JSONObject()
            .put("text", text.take(4096))
            .put("format", "qr")
    }

    private fun queryDisplayName(uri: Uri): String? = try {
        contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { cursor ->
            if (cursor.moveToFirst()) cursor.getString(0) else null
        }
    } catch (error: RuntimeException) {
        null
    }

    private fun begin(kind: Int, requestId: Int): CompletableFuture<JSONObject> {
        synchronized(lock) {
            if (pending != null) {
                throw CapabilityException(
                    CapabilityContract.ERROR_UNAVAILABLE,
                    "another interactive request is already open",
                )
            }
            if (requestId <= 0) throw invalidParams("request id is invalid")
            val future = CompletableFuture<JSONObject>()
            pending = future
            activeRequestId = requestId
            activeKind = kind
            return future
        }
    }

    private fun await(future: CompletableFuture<JSONObject>, timeoutMs: Long, kind: Int): JSONObject {
        return try {
            future.get(timeoutMs.coerceIn(1_000L, 180_000L), TimeUnit.MILLISECONDS)
        } catch (error: TimeoutException) {
            clearIfActive(kind)
            runOnUiThread { finishActivity(requestCode(kind)) }
            closeAfterRequest()
            throw CapabilityException(CapabilityContract.ERROR_TIMEOUT, "user interaction timed out")
        } catch (error: InterruptedException) {
            Thread.currentThread().interrupt()
            clearIfActive(kind)
            throw CapabilityException(CapabilityContract.ERROR_UNAVAILABLE, "request interrupted")
        } catch (error: ExecutionException) {
            clearIfActive(kind)
            val cause = error.cause
            if (cause is CapabilityException) throw cause
            throw CapabilityException(CapabilityContract.ERROR_UNAVAILABLE, "request failed")
        }
    }

    private fun clearIfActive(kind: Int) {
        synchronized(lock) {
            if (activeKind == kind) {
                pending = null
                pendingPickedDirectory = null
                activeRequestId = -1
                activeKind = KIND_NONE
            }
        }
    }

    /**
     * Finishes the transparent trampoline once the result has been delivered,
     * so it never swallows the next Back press while idle. A request that
     * arrives within the grace window reuses the still-attached bridge.
     */
    private fun closeAfterRequest() {
        runOnUiThread {
            window?.decorView?.postDelayed({
                val idle = synchronized(lock) { pending == null }
                if (idle && !isFinishing) finish()
            }, 250L)
        }
    }

    private fun failPending(future: CompletableFuture<JSONObject>, code: String, message: String) {
        synchronized(lock) {
            pending = null
            pendingPickedDirectory = null
            activeRequestId = -1
            activeKind = KIND_NONE
        }
        future.completeExceptionally(CapabilityException(code, message))
    }

    private fun cancelled(): CapabilityException =
        CapabilityException(CapabilityContract.ERROR_USER_CANCELLED, "user cancelled")

    private fun normalizeErrorCode(code: String?): String = when (code) {
        CapabilityContract.ERROR_PERMISSION_DENIED -> CapabilityContract.ERROR_PERMISSION_DENIED
        CapabilityContract.ERROR_TIMEOUT -> CapabilityContract.ERROR_TIMEOUT
        CapabilityContract.ERROR_UNAVAILABLE -> CapabilityContract.ERROR_UNAVAILABLE
        else -> CapabilityContract.ERROR_USER_CANCELLED
    }

    private fun requestCode(kind: Int): Int = when (kind) {
        KIND_PICK_DOCUMENT -> REQUEST_PICK_DOCUMENT
        KIND_PICK_DIRECTORY -> REQUEST_PICK_DIRECTORY
        else -> REQUEST_SCAN_QR
    }

    private companion object {
        const val KIND_NONE = 0
        const val KIND_PICK_DOCUMENT = 1
        const val KIND_PICK_DIRECTORY = 2
        const val KIND_SCAN_QR = 3
        const val REQUEST_PICK_DOCUMENT = 0x1001
        const val REQUEST_PICK_DIRECTORY = 0x1002
        const val REQUEST_SCAN_QR = 0x1003
        const val REQUEST_ALL_FILES_ACCESS = 0x1004
        const val REQUEST_LEGACY_STORAGE_PERMISSION = 0x1005
        const val TAG = "DshCapabilityUi"
    }
}
