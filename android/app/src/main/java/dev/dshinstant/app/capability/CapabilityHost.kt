package dev.dshinstant.app.capability

import android.content.Context
import org.json.JSONObject

/**
 * Method dispatch for the capability channel. Runs on server worker threads;
 * UI work is delegated to the activity-attached [CapabilityUiBridge].
 */
internal class CapabilityHost(private val context: Context) {
    private val notifications = CapabilityNotifications(context)
    private val clipboard = CapabilityClipboard(context)
    private val haptics = CapabilityHaptics(context)
    private val device = CapabilityDeviceInfo(context)
    private val staged = StagedFiles(context)

    fun dispatch(
        method: String,
        params: JSONObject?,
        requestId: Int,
    ): JSONObject = when (method) {
        CapabilityContract.METHOD_NOTIFICATIONS_POST -> notifications.post(params)
        CapabilityContract.METHOD_NOTIFICATIONS_CANCEL -> notifications.cancel(params)
        CapabilityContract.METHOD_FILES_PICK_DOCUMENT -> pickDocument(params, requestId)
        CapabilityContract.METHOD_FILES_PICK_DIRECTORY -> pickDirectory(params, requestId)
        CapabilityContract.METHOD_CAMERA_SCAN_QR -> scanQr(params, requestId)
        CapabilityContract.METHOD_CLIPBOARD_READ -> clipboard.readText()
        CapabilityContract.METHOD_CLIPBOARD_WRITE -> {
            val text = CapabilityJson.readString(params, "text", CapabilityContract.MAX_CLIPBOARD_CHARS)
                ?: throw invalidParams("clipboard.writeText requires text")
            clipboard.writeText(text)
        }
        CapabilityContract.METHOD_HAPTICS_IMPACT -> {
            val style = CapabilityJson.readString(params, "style", 16)
                ?: throw invalidParams("haptics.impact requires a style")
            haptics.impact(style)
        }
        CapabilityContract.METHOD_DEVICE_INFO -> device.info()
        else -> throw CapabilityException(
            CapabilityContract.ERROR_UNAVAILABLE,
            "method is not implemented by this host",
        )
    }

    private fun pickDocument(params: JSONObject?, requestId: Int): JSONObject {
        val bridge = requireUiBridge()
        val mimeTypes = CapabilityJson.stringArray(params, "mimeTypes").ifEmpty { arrayOf("*/*") }
        val maxBytes = readLong(params, "maxBytes", CapabilityContract.DEFAULT_PICK_BYTES)
            .coerceIn(1L, CapabilityContract.MAX_PICK_BYTES)
        val result = bridge.pickDocument(mimeTypes, maxBytes, PICK_TIMEOUT_MS, requestId)
        val uri = result.optString("uri")
        if (uri.isBlank()) {
            throw CapabilityException(CapabilityContract.ERROR_UNAVAILABLE, "picker returned no URI")
        }
        val name = result.optString("name").takeIf { it.isNotBlank() }
        val mimeType = result.optString("mimeType").takeIf { it.isNotBlank() }
        return staged.pickDocument(uri, name, mimeType, maxBytes)
    }

    private fun pickDirectory(params: JSONObject?, requestId: Int): JSONObject {
        val bridge = requireUiBridge()
        val result = bridge.pickDirectory(PICK_TIMEOUT_MS, requestId)
        val uri = result.optString("uri")
        if (uri.isBlank()) {
            throw CapabilityException(CapabilityContract.ERROR_UNAVAILABLE, "picker returned no URI")
        }
        val name = result.optString("name").takeIf { it.isNotBlank() }
        return staged.pickDirectory(uri, name, persisted = true)
    }

    private fun scanQr(params: JSONObject?, requestId: Int): JSONObject {
        val bridge = requireUiBridge()
        val formats = CapabilityJson.stringArray(params, "formats").ifEmpty { arrayOf("qr") }
        val unsupported = formats.filterNot { format ->
            format.equals("qr", ignoreCase = true) || format.equals("qrcode", ignoreCase = true)
        }
        if (unsupported.isNotEmpty()) {
            throw invalidParams("only QR scanning is supported")
        }
        val prompt = CapabilityJson.readString(params, "prompt", 120)?.trim()?.takeIf { it.isNotEmpty() }
        val timeoutMs = readLong(params, "timeoutMs", CapabilityContract.DEFAULT_SCAN_TIMEOUT_MS)
            .coerceIn(10_000L, CapabilityContract.DEFAULT_SCAN_TIMEOUT_MS)
        val result = bridge.scanQr(arrayOf("qr"), prompt, timeoutMs, requestId)
        val text = result.optString("text")
        if (text.isBlank()) {
            throw CapabilityException(CapabilityContract.ERROR_UNAVAILABLE, "scanner returned no payload")
        }
        return JSONObject().put("text", text).put("format", "qr")
    }

    private fun requireUiBridge(): CapabilityUiBridge = CapabilityRuntime.awaitUiBridge(context)
        ?: throw CapabilityException(
            CapabilityContract.ERROR_UNAVAILABLE,
            "foreground UI is not attached",
        )

    private fun readLong(params: JSONObject?, name: String, fallback: Long): Long {
        val raw = params?.opt(name) ?: return fallback
        if (raw !is Number) throw invalidParams("$name must be a number")
        val value = raw.toLong()
        if (value <= 0L) throw invalidParams("$name must be positive")
        return value
    }

    private companion object {
        const val PICK_TIMEOUT_MS = 60_000L
    }
}
