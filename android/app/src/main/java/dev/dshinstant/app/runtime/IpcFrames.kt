package dev.dshinstant.app.runtime

import org.json.JSONException
import org.json.JSONObject

/**
 * Frames the shell and the host process exchange on their private socket.
 *
 * These are the task-04 subset of `packages/android-protocol`'s host-auth
 * contract: the shell only needs to know that the host started ([HostFrame.Starting]),
 * where it listens ([HostFrame.Ready]), why it gave up ([HostFrame.Fatal]) and
 * that it stopped cleanly ([HostFrame.ShutdownComplete]). Task 05 adds
 * `auth-credential` to the same stream; unknown frame types are ignored here so
 * that addition cannot break task 04's handshake.
 */
internal sealed interface HostFrame {
    /** First frame: the process is alive and running the expected protocol. */
    data class Starting(
        val protocolVersion: Int,
        val pid: Long,
        val runtimeVersion: String?,
    ) : HostFrame

    /** The runtime is serving the UI on [host]:[port]. */
    data class Ready(
        val host: String,
        val port: Int,
        val profile: String?,
        val pid: Long?,
    ) : HostFrame

    /** The host cannot serve and is exiting. */
    data class Fatal(val code: String, val message: String) : HostFrame

    /** Answer to a shutdown request. */
    data class ShutdownComplete(val exitCode: Int, val clean: Boolean) : HostFrame
}

/** JSON-lines codec for [HostFrame], plus the shutdown request the shell writes. */
internal object HostFrameCodec {
    /** Protocol version this shell implements, matching `packages/android-protocol`. */
    const val PROTOCOL_VERSION = 1

    /** Largest single frame accepted from the host; matches the protocol's 1 MiB frame limit. */
    const val MAX_FRAME_CHARS = 1_048_576

    /**
     * Parse one line from the socket.
     * @returns the frame, or `null` for blank lines, unknown types and malformed payloads.
     */
    fun parse(line: String): HostFrame? {
        val trimmed = line.trim()
        if (trimmed.isEmpty() || trimmed.length > MAX_FRAME_CHARS) return null
        val json = try {
            JSONObject(trimmed)
        } catch (_: JSONException) {
            return null
        }
        return when (json.optString("type")) {
            "starting" -> HostFrame.Starting(
                protocolVersion = json.optInt("protocolVersion", -1),
                pid = json.optLong("pid", -1L),
                runtimeVersion = json.optString("runtimeVersion").takeIf { it.isNotEmpty() },
            )

            "ready" -> {
                val host = json.optString("host").takeIf { it.isNotEmpty() } ?: return null
                val port = json.optInt("port", -1)
                if (port !in 1..65535) return null
                HostFrame.Ready(
                    host = host,
                    port = port,
                    profile = json.optString("profile").takeIf { it.isNotEmpty() },
                    pid = json.optLong("pid", -1L).takeIf { it > 0L },
                )
            }

            "fatal" -> HostFrame.Fatal(
                code = json.optString("code").ifEmpty { "UNKNOWN" },
                message = json.optString("message").ifEmpty { "host reported a fatal error" },
            )

            "shutdown-complete" -> HostFrame.ShutdownComplete(
                exitCode = json.optInt("exitCode", -1),
                clean = json.optBoolean("clean", false),
            )

            else -> null
        }
    }

    /** Encode the shutdown request the shell sends before it escalates to signals. */
    fun requestShutdown(reason: String, graceMs: Long): String = JSONObject()
        .put("type", "shutdown")
        .put("protocolVersion", PROTOCOL_VERSION)
        .put("reason", reason)
        .put("graceMs", graceMs)
        .put("requestedBy", "shell")
        .toString()
}
