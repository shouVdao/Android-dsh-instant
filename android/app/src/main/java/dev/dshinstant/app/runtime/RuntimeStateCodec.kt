package dev.dshinstant.app.runtime

import org.json.JSONException
import org.json.JSONObject

/**
 * JSON form of [RuntimeState], the only thing that crosses the process boundary
 * between `DshHostService` (`:host`) and [RuntimeClient] (the UI process).
 *
 * Decoding never throws: an unknown state name or a malformed number yields
 * `null` so an older UI can keep running against a newer host process instead
 * of crashing on a message it does not understand.
 */
internal object RuntimeStateCodec {
    /** Wire name of [RuntimeState.NotInstalled]. */
    private const val NOT_INSTALLED = "not-installed"
    /** Wire name of [RuntimeState.Installed]. */
    private const val INSTALLED = "installed"
    /** Wire name of [RuntimeState.Starting]. */
    private const val STARTING = "starting"
    /** Wire name of [RuntimeState.Running]. */
    private const val RUNNING = "running"
    /** Wire name of [RuntimeState.Stopping]. */
    private const val STOPPING = "stopping"
    /** Wire name of [RuntimeState.Installing]. */
    private const val INSTALLING = "installing"
    /** Wire name of [RuntimeState.Failed]. */
    private const val FAILED = "failed"

    /** Encode a state for a `Messenger` payload. */
    fun encode(state: RuntimeState): String = when (state) {
        RuntimeState.NotInstalled -> JSONObject().put("state", NOT_INSTALLED).toString()
        is RuntimeState.Installing -> JSONObject()
            .put("state", INSTALLING)
            .put("phase", state.phase.wire)
            .put("progress", state.progress.toDouble())
            .toString()

        is RuntimeState.Installed -> JSONObject()
            .put("state", INSTALLED)
            .put("version", state.version)
            .toString()

        RuntimeState.Starting -> JSONObject().put("state", STARTING).toString()
        is RuntimeState.Running -> JSONObject()
            .put("state", RUNNING)
            .put("host", state.host)
            .put("port", state.port)
            .put("pid", state.pid)
            .toString()

        RuntimeState.Stopping -> JSONObject().put("state", STOPPING).toString()
        is RuntimeState.Failed -> JSONObject()
            .put("state", FAILED)
            .put("code", state.code.wire)
            .put("message", state.message)
            .toString()
    }

    /** Decode a state, or return `null` when the payload is not a known state. */
    fun decode(payload: String?): RuntimeState? {
        if (payload.isNullOrEmpty()) return null
        return try {
            val json = JSONObject(payload)
            when (json.optString("state")) {
                NOT_INSTALLED -> RuntimeState.NotInstalled
                STARTING -> RuntimeState.Starting
                STOPPING -> RuntimeState.Stopping
                INSTALLING -> {
                    val phase = InstallPhase.fromWire(json.optString("phase")) ?: return null
                    val progress = json.optDouble("progress", 0.0).toFloat().coerceIn(0f, 1f)
                    RuntimeState.Installing(phase, progress)
                }

                INSTALLED -> {
                    val version = json.optString("version").takeIf { it.isNotEmpty() } ?: return null
                    RuntimeState.Installed(version)
                }

                RUNNING -> {
                    val host = json.optString("host").takeIf { it.isNotEmpty() } ?: return null
                    val port = json.optInt("port", -1)
                    val pid = json.optLong("pid", -1L)
                    if (port !in 1..65535) return null
                    RuntimeState.Running(host, port, pid)
                }

                FAILED -> {
                    val code = FailureCode.fromWire(json.optString("code")) ?: FailureCode.INSTALL_FAILED
                    val message = json.optString("message").ifEmpty { code.wire }
                    RuntimeState.Failed(code, message)
                }

                else -> null
            }
        } catch (_: JSONException) {
            null
        }
    }
}
