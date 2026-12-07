package dev.dshinstant.app.capability

import android.content.Context
import dev.dshinstant.app.hosts.FilesHostStore
import dev.dshinstant.app.hosts.HostRegistryCodec
import dev.dshinstant.app.hosts.HostRegistryException
import dev.dshinstant.app.runtime.AndroidProfile
import dev.dshinstant.app.security.SshKeyStore
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException

/**
 * Method dispatch for the capability channel. Runs on server worker threads;
 * UI work is delegated to the activity-attached [CapabilityUiBridge] and shell
 * host switching to [CapabilityHostShellBridge].
 */
internal class CapabilityHost(private val context: Context) {
    private val notifications = CapabilityNotifications(context)
    private val clipboard = CapabilityClipboard(context)
    private val haptics = CapabilityHaptics(context)
    private val device = CapabilityDeviceInfo(context)
    private val staged = StagedFiles(context)
    private val image = CapabilityImage(context)
    private val sshKeys by lazy { SshKeyStore.createDefault(context.applicationContext ?: context) }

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
        CapabilityContract.METHOD_HOSTS_LIST -> hostsList()
        CapabilityContract.METHOD_HOSTS_SYNC -> hostsSync(params)
        CapabilityContract.METHOD_HOSTS_SWITCH_TO -> hostsSwitchTo(params)
        CapabilityContract.METHOD_HOSTS_NOTIFY_TUNNEL_STATE -> hostsNotifyTunnelState(params)
        CapabilityContract.METHOD_HOSTS_SET_PROFILE_MODE -> hostsSetProfileMode(params)
        CapabilityContract.METHOD_SSH_KEYS_LIST -> sshKeysList()
        CapabilityContract.METHOD_SSH_KEYS_IMPORT -> sshKeysImport(params)
        CapabilityContract.METHOD_SSH_KEYS_READ -> sshKeysRead(params)
        CapabilityContract.METHOD_SSH_KEYS_DELETE -> sshKeysDelete(params)
        CapabilityContract.METHOD_IMAGE_PROCESS -> image.process(params)
        else -> throw CapabilityException(
            CapabilityContract.ERROR_UNAVAILABLE,
            "method is not implemented by this host",
        )
    }

    private fun hostsList(): JSONObject {
        CapabilityRuntime.hostShellBridgeOrNull()?.let { return it.listHosts() }
        val appContext = context.applicationContext ?: context
        val store = FilesHostStore(appContext)
        val raw = store.read()?.takeIf { it.isNotBlank() } ?: """{"schemaVersion":1,"hosts":[]}"""
        val prefs = appContext.getSharedPreferences("shell", Context.MODE_PRIVATE)
        val selected = prefs.getString("selectedHostId", null)
        val profile = prefs.getString("profileMode", AndroidProfile.PROFILE_NAME) ?: AndroidProfile.PROFILE_NAME
        return JSONObject()
            .put("registryJson", raw)
            .put("selectedHostId", selected ?: JSONObject.NULL)
            .put("profileMode", AndroidProfile.normalizeProfileName(profile))
    }

    private fun hostsSync(params: JSONObject?): JSONObject {
        val registryJson = CapabilityJson.readString(params, "registryJson", 262_144)
            ?: throw invalidParams("hosts.sync requires registryJson")
        try {
            HostRegistryCodec.parse(registryJson)
        } catch (error: HostRegistryException) {
            throw invalidParams(error.message ?: "invalid host registry")
        }
        val hasSelection = params?.has("selectedHostId") == true
        val selected = if (hasSelection && params?.isNull("selectedHostId") != true) {
            params?.optString("selectedHostId")?.takeIf { it.isNotBlank() }
        } else {
            null
        }
        val bridge = CapabilityRuntime.hostShellBridgeOrNull()
        if (bridge != null) {
            bridge.syncHosts(registryJson, selected, hasSelection)
        } else {
            FilesHostStore(context.applicationContext ?: context).write(registryJson)
        }
        return JSONObject().put("ok", true)
    }

    private fun hostsSwitchTo(params: JSONObject?): JSONObject {
        val hostId = CapabilityJson.readString(params, "hostId", 64)
            ?: throw invalidParams("hosts.switchTo requires hostId")
        val origin = CapabilityJson.readString(params, "origin", 255)
        val url = CapabilityJson.readString(params, "url", 2048)
        val transportType = CapabilityJson.readString(params, "transportType", 32)
        val loopbackIp = CapabilityJson.readString(params, "loopbackIp", 32)
        val bridge = CapabilityRuntime.hostShellBridgeOrNull()
            ?: throw CapabilityException(CapabilityContract.ERROR_UNAVAILABLE, "foreground UI is not attached")
        val switched = bridge.switchToHost(hostId, origin, url, transportType, loopbackIp)
        return JSONObject().put("switched", switched)
    }

    private fun hostsNotifyTunnelState(params: JSONObject?): JSONObject {
        val hostId = CapabilityJson.readString(params, "hostId", 64)
            ?: throw invalidParams("hosts.notifyTunnelState requires hostId")
        val state = CapabilityJson.readString(params, "state", 32)
            ?: throw invalidParams("hosts.notifyTunnelState requires state")
        val origin = CapabilityJson.readString(params, "origin", 255)
        val loopbackIp = CapabilityJson.readString(params, "loopbackIp", 32)
        val message = CapabilityJson.readString(params, "message", 300)
        CapabilityRuntime.hostShellBridgeOrNull()?.notifyTunnelState(hostId, state, origin, loopbackIp, message)
        return JSONObject().put("ok", true)
    }

    private fun hostsSetProfileMode(params: JSONObject?): JSONObject {
        val requested = CapabilityJson.readString(params, "profileMode", 32)
            ?: throw invalidParams("hosts.setProfileMode requires profileMode")
        if (requested != AndroidProfile.PROFILE_NAME && requested != AndroidProfile.CLIENT_PROFILE_NAME) {
            throw invalidParams("unsupported profileMode")
        }
        val bridge = CapabilityRuntime.hostShellBridgeOrNull()
        val effective = if (bridge != null) {
            bridge.setProfileMode(requested)
        } else {
            val prefs = (context.applicationContext ?: context).getSharedPreferences("shell", Context.MODE_PRIVATE)
            prefs.edit().putString("profileMode", requested).apply()
            requested
        }
        return JSONObject().put("profileMode", effective)
    }

    private fun sshKeysList(): JSONObject {
        val array = JSONArray()
        for (meta in sshKeys.list()) {
            array.put(
                JSONObject()
                    .put("identityRef", meta.identityRef)
                    .put("label", meta.label)
                    .put("fingerprint", meta.fingerprint)
                    .put("createdAt", meta.createdAt),
            )
        }
        return JSONObject().put("keys", array)
    }

    private fun sshKeysImport(params: JSONObject?): JSONObject {
        val label = CapabilityJson.readString(params, "label", 64)
            ?: throw invalidParams("sshKeys.importKey requires label")
        val pem = CapabilityJson.readString(params, "privateKeyPem", 32_768)
            ?: throw invalidParams("sshKeys.importKey requires privateKeyPem")
        val requestedRef = CapabilityJson.readString(params, "identityRef", 64)
        val meta = try {
            sshKeys.importKey(label, pem, requestedRef)
        } catch (error: IllegalArgumentException) {
            throw invalidParams(error.message ?: "invalid SSH key")
        } catch (_: IOException) {
            throw CapabilityException(CapabilityContract.ERROR_UNAVAILABLE, "failed to store SSH key in Keystore")
        }
        return JSONObject()
            .put("identityRef", meta.identityRef)
            .put("label", meta.label)
            .put("fingerprint", meta.fingerprint)
            .put("createdAt", meta.createdAt)
    }

    private fun sshKeysRead(params: JSONObject?): JSONObject {
        val identityRef = CapabilityJson.readString(params, "identityRef", 64)
            ?: throw invalidParams("sshKeys.readPrivateKey requires identityRef")
        val pem = try {
            sshKeys.readPrivateKey(identityRef)
        } catch (error: IllegalArgumentException) {
            throw invalidParams(error.message ?: "invalid identityRef")
        } catch (_: IOException) {
            throw CapabilityException(CapabilityContract.ERROR_UNAVAILABLE, "SSH key not found")
        }
        return JSONObject().put("privateKeyPem", pem)
    }

    private fun sshKeysDelete(params: JSONObject?): JSONObject {
        val identityRef = CapabilityJson.readString(params, "identityRef", 64)
            ?: throw invalidParams("sshKeys.deleteKey requires identityRef")
        return JSONObject().put("deleted", sshKeys.deleteKey(identityRef))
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
        val resolvedPath = result.optString("path").takeIf { it.isNotBlank() }
        return staged.pickDirectory(uri, name, persisted = true, resolvedPath = resolvedPath)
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
        const val PICK_TIMEOUT_MS = 120_000L
    }
}
