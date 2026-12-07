package dev.dshinstant.app.capability

import android.content.Context
import java.io.File

/**
 * Wire contract for the app-private capability channel.
 *
 * The Node bridge in `packages/dsh-android-bridge` speaks the same frame
 * envelope: one JSON object per line, `protocolVersion` 1, integer request ids.
 * This channel is not authenticated with a secret: it lives in the app-private
 * data directory, the directory is mode 0700 and the socket 0600, and only the
 * app's own UID (the embedded Node runtime runs in the same app) can connect.
 */
internal object CapabilityContract {
    const val PROTOCOL_VERSION = 1
    const val SOCKET_DIR = "capability-ipc"
    const val SOCKET_FILE = "capability.sock"
    const val MAX_FRAME_CHARS = 1_048_576

    /** Incoming ACTION_SEND/ACTION_VIEW payloads: hard cap over the whole batch. */
    const val MAX_INCOMING_SHARE_BYTES = 32L * 1024 * 1024

    /** SAF picks are staged copies; clamp of the requested `maxBytes`. */
    const val MAX_PICK_BYTES = 32L * 1024 * 1024
    const val DEFAULT_PICK_BYTES = 16L * 1024 * 1024
    const val PICKED_DIR = "capability-picked"
    const val SHARES_DIR = "incoming-shares"
    const val STAGED_TTL_MS = 24L * 60 * 60 * 1000

    const val MAX_CLIPBOARD_CHARS = 262_144
    const val MAX_SHARE_TEXT_CHARS = 8192
    const val MAX_TITLE_CHARS = 200
    const val MAX_BODY_CHARS = 500
    const val DEFAULT_SCAN_TIMEOUT_MS = 120_000L

    const val NOTIFICATION_CHANNEL_ID = "dsh_agent_events"
    const val NOTIFICATION_CHANNEL_NAME = "Agent activity"
    const val NOTIFICATION_GROUP = "dsh_agent"

    const val EXTRA_NOTIFICATION_ID = "dev.dshinstant.app.extra.NOTIFICATION_ID"
    const val EXTRA_NOTIFICATION_KEY = "dev.dshinstant.app.extra.NOTIFICATION_KEY"
    const val EXTRA_SESSION_ID = "dev.dshinstant.app.extra.SESSION_ID"
    const val EXTRA_CATEGORY = "dev.dshinstant.app.extra.CATEGORY"
    const val EXTRA_CLICKED_AT = "dev.dshinstant.app.extra.CLICKED_AT"
    const val EXTRA_ERROR_CODE = "dev.dshinstant.app.extra.ERROR_CODE"

    /* ------------------------------- methods ------------------------------- */
    const val METHOD_NOTIFICATIONS_POST = "notifications.post"
    const val METHOD_NOTIFICATIONS_CANCEL = "notifications.cancel"
    const val METHOD_FILES_PICK_DOCUMENT = "files.pickDocument"
    const val METHOD_FILES_PICK_DIRECTORY = "files.pickDirectory"
    const val METHOD_CAMERA_SCAN_QR = "camera.scanQr"
    const val METHOD_CLIPBOARD_READ = "clipboard.readText"
    const val METHOD_CLIPBOARD_WRITE = "clipboard.writeText"
    const val METHOD_HAPTICS_IMPACT = "haptics.impact"
    const val METHOD_DEVICE_INFO = "device.info"
    const val METHOD_HOSTS_LIST = "hosts.list"
    const val METHOD_HOSTS_SYNC = "hosts.sync"
    const val METHOD_HOSTS_SWITCH_TO = "hosts.switchTo"
    const val METHOD_HOSTS_NOTIFY_TUNNEL_STATE = "hosts.notifyTunnelState"
    const val METHOD_HOSTS_SET_PROFILE_MODE = "hosts.setProfileMode"
    const val METHOD_SSH_KEYS_LIST = "sshKeys.list"
    const val METHOD_SSH_KEYS_IMPORT = "sshKeys.importKey"
    const val METHOD_SSH_KEYS_READ = "sshKeys.readPrivateKey"
    const val METHOD_SSH_KEYS_DELETE = "sshKeys.deleteKey"
    const val METHOD_IMAGE_PROCESS = "image.process"

    /* -------------------------------- events ------------------------------- */
    const val EVENT_NOTIFICATION_CLICKED = "notification.clicked"
    const val EVENT_SHARE_RECEIVED = "share.received"
    const val EVENT_HOST_ACTIVATE = "host.activate"
    const val EVENT_NETWORK_CHANGED = "network.changed"

    /* ------------------------------ error codes ---------------------------- */
    const val ERROR_PERMISSION_DENIED = "PERMISSION_DENIED"
    const val ERROR_USER_CANCELLED = "USER_CANCELLED"
    const val ERROR_UNAVAILABLE = "UNAVAILABLE"
    const val ERROR_TIMEOUT = "TIMEOUT"
    const val ERROR_INVALID_URI = "INVALID_URI"
    const val ERROR_PAYLOAD_TOO_LARGE = "PAYLOAD_TOO_LARGE"
    const val ERROR_BAD_REQUEST = "BAD_REQUEST"

    val METHOD_PATTERN = Regex("^[a-z][a-zA-Z0-9]*(\\.[a-z][a-zA-Z0-9]*)+$")

    fun socketDir(context: Context): File = File(context.filesDir, SOCKET_DIR)
}

/** Failure surfaced to the Node bridge as a structured error frame. */
internal class CapabilityException(
    val code: String,
    override val message: String,
    val retryable: Boolean = false,
) : Exception(message)

internal fun invalidParams(message: String): CapabilityException =
    CapabilityException(CapabilityContract.ERROR_BAD_REQUEST, message)
