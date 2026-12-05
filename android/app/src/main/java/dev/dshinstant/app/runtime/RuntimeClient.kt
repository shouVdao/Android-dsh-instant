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

    /** Called on the main thread for every state change. */
    var onState: ((RuntimeState) -> Unit)? = null

    /** Called on the main thread with the one-shot sign-in URL when the host reports `ready`. */
    var onLoginUrl: ((String) -> Unit)? = null

    /** Called on the main thread whenever a new log tail arrives. */
    var onLogs: ((List<String>) -> Unit)? = null

    /** Whether the service is bound right now. */
    var isBound: Boolean = false
        private set

    /** One-shot sign-in URL of the last `ready`, consumed by the activity to open the UI. */
    var loginUrl: String? = null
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

    /** Start (or resume) the host through the foreground service. */
    fun start() {
        connect()
        dispatch(RuntimeContract.ACTION_START)
    }

    /** Ask the service to stop the host gracefully. */
    fun stop() {
        dispatch(RuntimeContract.ACTION_STOP)
    }

    /** Ask the service to stop the host and delete the installed tree. */
    fun reset() {
        dispatch(RuntimeContract.ACTION_RESET)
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

            RuntimeContract.MSG_LOGIN_URL -> {
                val url = message.data.getString(RuntimeContract.EXTRA_LOGIN_URL) ?: return
                loginUrl = url
                onLoginUrl?.invoke(url)
            }
        }
    }

    /** Publish a state to the flow and the listener, always on the main thread. */
    private fun publishState(state: RuntimeState) {
        // A one-shot login URL belongs to exactly one host boot; a fresh boot must not reuse it.
        if (state is RuntimeState.Starting || state is RuntimeState.Stopping || state is RuntimeState.NotInstalled) {
            loginUrl = null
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
    private fun dispatch(action: String) {
        val intent = Intent(appContext, DshHostService::class.java).setAction(action)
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
