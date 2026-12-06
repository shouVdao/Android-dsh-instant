package dev.dshinstant.app.runtime

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.Message
import android.os.Messenger
import android.os.RemoteException
import dev.dshinstant.app.security.HostAuthHandshake
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import org.json.JSONException
import org.json.JSONObject

/**
 * UI-process mirror of [DshHostService] (task 04 §2.2–§2.4).
 *
 * The activity never touches the runtime directly: it starts the foreground
 * service, binds to it, and observes [state] — a `StateFlow` fed by the service's
 * `Messenger` pushes. That keeps the loading page honest: it renders exactly what
 * the process that owns Node reported, including install progress and the final
 * failure code.
 *
 * @property appContext application context used for binding and starting.
 */
class RuntimeClient(context: Context) {
    /** Application context, so a leaked client cannot retain an activity. */
    private val appContext: Context = context.applicationContext

    /** Latest state, replayed to every new collector. */
    private val _state = MutableStateFlow<RuntimeState>(RuntimeState.NotInstalled)

    /** Redacted log lines, newest last. */
    private val _logs = MutableStateFlow<List<String>>(emptyList())

    /** Latest lifecycle state published by the host service. */
    val state: StateFlow<RuntimeState> = _state.asStateFlow()

    /** Latest log tail published by the host service. */
    val logs: StateFlow<List<String>> = _logs.asStateFlow()

    /**
     * In-memory authenticated loopback session handed from [DshHostService] to the UI process.
     * Call [wipe] immediately after injecting the HttpOnly cookie into WebView.
     */
    class LocalAuthSession(
        val host: String,
        val port: Int,
        credential: CharArray,
    ) {
        private val secret: CharArray = credential.copyOf()

        @Volatile
        private var wiped: Boolean = false

        @Synchronized
        fun copyCredential(): CharArray? = if (wiped) null else secret.copyOf()

        @Synchronized
        fun wipe() {
            if (wiped) return
            wiped = true
            HostAuthHandshake.wipe(secret)
        }
    }

    /** Called on the main thread for every state change. */
    var onState: ((RuntimeState) -> Unit)? = null

    /** Called on the main thread with the loopback session + credential when the host reports `ready`. */
    var onAuthSession: ((LocalAuthSession) -> Unit)? = null

    /** Called on the main thread whenever a new log tail arrives. */
    var onLogs: ((List<String>) -> Unit)? = null

    /**
     * Called on the main thread with the backup path of a recovered profile patch,
     * or `null` when safe-mode recovery had no patch to move aside.
     */
    var onProfileRecovered: ((String?) -> Unit)? = null

    /** Whether the service is bound right now. */
    var isBound: Boolean = false
        private set

    /** Latest authenticated session, wiped immediately on consumption or stop/restart. */
    var authSession: LocalAuthSession? = null
        private set

    /** Messenger of the bound service, null while unbound. */
    private var service: Messenger? = null

    /** Receives service pushes on the main thread. */
    private val inbox = Messenger(Handler(Looper.getMainLooper(), Handler.Callback { message ->
        onServiceMessage(message)
        true
    }))

    /** Connection lifecycle: bind, subscribe, and survive a service crash by re-reporting it. */
    private val connection = object : ServiceConnection {
        override fun onServiceConnected(name: ComponentName?, binder: IBinder?) {
            val remote = binder?.let { Messenger(it) } ?: return
            service = remote
            isBound = true
            send(Message.obtain(null, RuntimeContract.MSG_CONNECT).apply {
                replyTo = inbox
                data.putInt("limit", DEFAULT_LOG_TAIL)
            })
        }

        override fun onServiceDisconnected(name: ComponentName?) {
            service = null
            isBound = false
            publishState(RuntimeState.Failed(FailureCode.SERVICE_UNAVAILABLE, "the host service went away"))
        }
    }

    /** Bind to the service without starting the runtime; safe from `onCreate`. */
    fun connect() {
        if (isBound) return
        val intent = Intent(appContext, DshHostService::class.java)
        isBound = appContext.bindService(intent, connection, Context.BIND_AUTO_CREATE)
    }

    /** Unbind; a started service keeps running. */
    fun disconnect() {
        if (!isBound) return
        isBound = false
        try {
            appContext.unbindService(connection)
        } catch (_: IllegalArgumentException) {
            // Already unbound, for example after the service crashed.
        }
        service = null
    }

    /** Start (or resume) the host through the foreground service with the requested profile. */
    fun start(profileName: String = AndroidProfile.PROFILE_NAME) {
        connect()
        dispatch(RuntimeContract.ACTION_START, profileName)
    }

    /** Ask the service to stop the host gracefully. */
    fun stop() {
        wipeAuthSession()
        dispatch(RuntimeContract.ACTION_STOP)
    }

    /** Ask the service to restart the host with a fresh ephemeral port and fresh credential. */
    fun restart(profileName: String = AndroidProfile.PROFILE_NAME) {
        connect()
        wipeAuthSession()
        dispatch(RuntimeContract.ACTION_RESTART, profileName)
    }

    /** Ask the service to stop the host and delete the installed tree. */
    fun reset() {
        wipeAuthSession()
        dispatch(RuntimeContract.ACTION_RESET)
    }

    /** Ask the service to recover the Android profile (safe mode) and restart the host. */
    fun recoverProfile() {
        send(Message.obtain(null, RuntimeContract.MSG_RECOVER_PROFILE))
    }

    /** Wipe any in-memory credential cached in this client immediately. */
    fun wipeAuthSession() {
        authSession?.wipe()
        authSession = null
    }

    /** Request a fresh log tail; the answer arrives through [logs]. */
    fun requestLogs(limit: Int = DEFAULT_LOG_TAIL) {
        val remote = service ?: return
        send(Message.obtain(null, RuntimeContract.MSG_LOGS).apply {
            replyTo = inbox
            data.putInt("limit", limit)
        }, remote)
    }

    /** Handle a `Messenger` push from the service. */
    private fun onServiceMessage(message: Message) {
        when (message.what) {
            RuntimeContract.MSG_STATE -> {
                val payload = message.data.getString(RuntimeContract.EXTRA_STATE)
                val decoded = RuntimeStateCodec.decode(payload) ?: return
                publishState(decoded)
            }

            RuntimeContract.MSG_LOG_TAIL -> {
                val payload = message.data.getString(RuntimeContract.EXTRA_LOGS) ?: return
                val lines = parseLogTail(payload)
                _logs.value = lines
                onLogs?.invoke(lines)
            }

            RuntimeContract.MSG_AUTH_SESSION -> {
                val host = message.data.getString(RuntimeContract.EXTRA_AUTH_HOST) ?: return
                val port = message.data.getInt(RuntimeContract.EXTRA_AUTH_PORT, -1)
                val rawCred = message.data.getCharArray(RuntimeContract.EXTRA_AUTH_CREDENTIAL) ?: return
                try {
                    if (host != HostAuthHandshake.LOOPBACK_HOST || port !in 1024..65535) return
                    val session = LocalAuthSession(host, port, rawCred)
                    wipeAuthSession()
                    authSession = session
                    onAuthSession?.invoke(session)
                } finally {
                    HostAuthHandshake.wipe(rawCred)
                }
            }

            RuntimeContract.MSG_PROFILE_RECOVERED -> {
                onProfileRecovered?.invoke(message.data.getString(RuntimeContract.EXTRA_PROFILE_BACKUP))
            }
        }
    }

    /** Publish a state to the flow and the listener, always on the main thread. */
    private fun publishState(state: RuntimeState) {
        // An auth credential belongs to exactly one host boot; wipe it on stop, restart, or failure.
        if (state !is RuntimeState.Running) {
            wipeAuthSession()
        }
        _state.value = state
        onState?.invoke(state)
    }

    /** Parse `{"lines":[{"seq":1,"line":"…"}]}` into display lines. */
    private fun parseLogTail(payload: String): List<String> = try {
        val lines = JSONObject(payload).optJSONArray("lines") ?: return emptyList()
        buildList(lines.length()) {
            for (index in 0 until lines.length()) {
                val entry = lines.optJSONObject(index) ?: continue
                val sequence = entry.optLong("seq", 0L)
                val text = entry.optString("line")
                add(if (sequence > 0L) "%d %s".format(sequence, text) else text)
            }
        }
    } catch (_: JSONException) {
        emptyList()
    }

    /** Send one message to the bound service, dropping it when the process is gone. */
    private fun send(message: Message, target: Messenger? = service) {
        if (target == null) return
        try {
            target.send(message)
        } catch (_: RemoteException) {
            service = null
            isBound = false
        }
    }

    /** Deliver a service intent, translating a background-start refusal into a visible failure. */
    private fun dispatch(action: String, profileName: String? = null) {
        val intent = Intent(appContext, DshHostService::class.java).setAction(action).apply {
            if (profileName != null) {
                putExtra(RuntimeContract.EXTRA_PROFILE, AndroidProfile.normalizeProfileName(profileName))
            }
        }
        try {
            appContext.startForegroundService(intent)
            android.util.Log.i("DshShell", "dispatch $action accepted")
        } catch (exception: RuntimeException) {
            android.util.Log.i(
                "DshShell",
                "dispatch $action failed: ${exception.javaClass.simpleName}: ${exception.message}",
            )
            publishState(RuntimeState.Failed(FailureCode.SERVICE_UNAVAILABLE, exception.message ?: "cannot start the host service"))
        }
    }

    private companion object {
        /** Lines requested when the UI subscribes. */
        const val DEFAULT_LOG_TAIL = 200
    }
}
