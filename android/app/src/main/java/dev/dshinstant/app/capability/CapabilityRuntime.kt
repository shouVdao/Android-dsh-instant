package dev.dshinstant.app.capability

import android.content.Context
import android.content.Intent
import android.os.SystemClock
import android.util.Log
import org.json.JSONObject

/**
 * Blocking UI operations the capability host needs (SAF pickers, QR scanner).
 *
 * The implementation lives in the shell (MainActivity): Android's activity
 * result APIs are UI-thread bound, while capability handlers run on a worker
 * thread, so the bridge owns the small amount of trampolining and blocks until
 * the activity finishes or the timeout fires. Every method either returns the
 * staged result object or throws [CapabilityException].
 */
interface CapabilityUiBridge {
    fun pickDocument(mimeTypes: Array<String>, maxBytes: Long, timeoutMs: Long, requestId: Int): JSONObject

    fun pickDirectory(timeoutMs: Long, requestId: Int): JSONObject

    fun scanQr(formats: Array<String>, prompt: String?, timeoutMs: Long, requestId: Int): JSONObject

    /** Abort an in-flight operation (AbortSignal from the bridge). */
    fun cancel(requestId: Int)
}

/**
 * Shell-side callbacks invoked when the Node `dsh-android-remote-hosts` plugin
 * syncs hosts, requests a WebView host switch, updates tunnel state, or toggles
 * between the full `android` and lean `android-client` profiles (Task 09).
 */
interface CapabilityHostShellBridge {
    fun listHosts(): JSONObject
    fun syncHosts(registryJson: String, selectedHostId: String?, hasSelection: Boolean)
    fun switchToHost(
        hostId: String,
        origin: String?,
        url: String?,
        transportType: String?,
        loopbackIp: String?,
    ): Boolean
    fun notifyTunnelState(
        hostId: String,
        state: String,
        origin: String?,
        loopbackIp: String?,
        message: String?,
    )
    fun setProfileMode(profileMode: String): String
}

/**
 * Process-wide capability channel registry.
 *
 * The server runs in the main app process (started from the shell or from the
 * share/notification entry points) and the embedded Node runtime in `:host`
 * connects to the same filesystem socket; Unix sockets are process-agnostic
 * within one UID, so no cross-process UI bridge is required.
 */
object CapabilityRuntime {
    @Volatile
    private var server: CapabilityServer? = null

    @Volatile
    private var uiBridge: CapabilityUiBridge? = null

    @Volatile
    private var hostShellBridge: CapabilityHostShellBridge? = null

    private val lock = Any()

    fun ensureStarted(context: Context) {
        synchronized(lock) {
            if (server != null) return
            val appContext = context.applicationContext ?: context
            val created = CapabilityServer(appContext, CapabilityHost(appContext))
            try {
                created.start()
            } catch (error: Exception) {
                // Channel startup failed (for example after a process restart
                // with a stale socket owner). The Node side reports UNAVAILABLE.
                Log.e(TAG, "capability channel unavailable: ${error.javaClass.simpleName}")
                return
            }
            server = created
        }
    }

    @Volatile
    private var uiLaunchPending = false

    fun attachUiBridge(bridge: CapabilityUiBridge?) {
        uiBridge = bridge
        if (bridge != null) uiLaunchPending = false
    }

    fun uiBridgeOrNull(): CapabilityUiBridge? = uiBridge

    fun attachHostShellBridge(bridge: CapabilityHostShellBridge?) {
        hostShellBridge = bridge
    }

    fun hostShellBridgeOrNull(): CapabilityHostShellBridge? = hostShellBridge

    /**
     * Returns the UI bridge, launching [CapabilityHostActivity] on demand when
     * it is not alive (for example after the user pressed Back on the
     * transparent trampoline activity). The launch is asynchronous, so this
     * waits briefly for `onCreate` to attach the bridge.
     */
    fun awaitUiBridge(context: Context, waitMs: Long = 1_500L): CapabilityUiBridge? {
        uiBridge?.let { return it }
        val appContext = context.applicationContext ?: context
        synchronized(lock) {
            if (!uiLaunchPending) {
                uiLaunchPending = true
                val intent = Intent(appContext, CapabilityHostActivity::class.java)
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                try {
                    appContext.startActivity(intent)
                } catch (error: RuntimeException) {
                    uiLaunchPending = false
                    Log.e(TAG, "capability UI launch failed: ${error.javaClass.simpleName}")
                    return null
                }
            }
        }
        val deadline = SystemClock.uptimeMillis() + waitMs.coerceIn(100L, 10_000L)
        while (SystemClock.uptimeMillis() < deadline) {
            uiBridge?.let { return it }
            try {
                Thread.sleep(25L)
            } catch (error: InterruptedException) {
                Thread.currentThread().interrupt()
                return null
            }
        }
        return null
    }

    /** Absolute path of the app-private channel socket (safe to pass as an env var). */
    fun socketPath(context: Context): java.io.File = java.io.File(
        CapabilityContract.socketDir(context.applicationContext ?: context),
        CapabilityContract.SOCKET_FILE,
    )

    fun publishShare(payload: JSONObject) {
        server?.publish(CapabilityContract.EVENT_SHARE_RECEIVED, payload)
    }

    fun publishNotificationClick(payload: JSONObject) {
        server?.publish(CapabilityContract.EVENT_NOTIFICATION_CLICKED, payload)
    }

    fun publishHostActivate(hostId: String) {
        val payload = JSONObject()
            .put("hostId", hostId)
            .put("requestedAt", java.time.Instant.now().toString())
        server?.publish(CapabilityContract.EVENT_HOST_ACTIVATE, payload)
    }

    fun publishNetworkChanged(online: Boolean, transport: String? = null) {
        val payload = JSONObject()
            .put("online", online)
            .put("changedAt", java.time.Instant.now().toString())
        if (!transport.isNullOrEmpty()) payload.put("transport", transport)
        server?.publish(CapabilityContract.EVENT_NETWORK_CHANGED, payload)
    }

    fun shutdown() {
        synchronized(lock) {
            server?.stop()
            server = null
            uiBridge = null
            hostShellBridge = null
        }
    }

    private const val TAG = "DshCapability"
}
