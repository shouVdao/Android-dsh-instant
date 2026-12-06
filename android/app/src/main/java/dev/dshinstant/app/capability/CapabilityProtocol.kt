package dev.dshinstant.app.capability

import org.json.JSONObject

/** Inbound frames the capability host understands. */
internal sealed interface CapabilityFrame {
    data class Request(val id: Int, val method: String, val params: JSONObject?) : CapabilityFrame
    data class Cancel(val id: Int, val reason: String?) : CapabilityFrame
}

internal sealed interface CapabilityParse {
    data class Ok(val frame: CapabilityFrame) : CapabilityParse
    data class Failure(val code: String, val message: String) : CapabilityParse
}

/**
 * Hand-written JSONL codec for the capability channel.
 *
 * The host is the server side: it only ever parses `request` and `cancel`
 * frames and only ever emits `response`, `error` and `event` frames. Keeping
 * the parser this narrow means malformed or hostile lines are rejected with a
 * neutral message instead of being echoed back.
 */
internal object CapabilityProtocol {
    fun parse(line: String): CapabilityParse {
        val trimmed = line.trim()
        if (trimmed.isEmpty()) return failure("empty frame")
        if (trimmed.length > CapabilityContract.MAX_FRAME_CHARS) return failure("frame too large")

        val json = try {
            JSONObject(trimmed)
        } catch (error: Exception) {
            return failure("frame is not a JSON object")
        }

        if (json.optInt("protocolVersion", -1) != CapabilityContract.PROTOCOL_VERSION) {
            return failure("unsupported protocol version")
        }

        return when (val kind = json.optString("kind", "")) {
            "request" -> parseRequest(json)
            "cancel" -> parseCancel(json)
            else -> failure("unsupported frame kind")
        }
    }

    private fun parseRequest(json: JSONObject): CapabilityParse {
        val id = json.opt("id")
        if (!isPositiveIntegral(id)) {
            return failure("request id must be a positive integer")
        }
        val method = json.opt("method")
        if (method !is String || !CapabilityContract.METHOD_PATTERN.matches(method)) {
            return failure("invalid method name")
        }
        val rawParams = json.opt("params")
        val params = when {
            rawParams == null || rawParams == JSONObject.NULL -> null
            rawParams is JSONObject -> rawParams
            else -> return failure("params must be an object")
        }
        val timeoutMs = json.opt("timeoutMs")
        if (timeoutMs != null && timeoutMs != JSONObject.NULL) {
            if (timeoutMs !is Number || timeoutMs.toLong() !in 1L..300_000L) {
                return failure("invalid timeout")
            }
        }
        return CapabilityParse.Ok(CapabilityFrame.Request((id as Number).toInt(), method, params))
    }

    private fun parseCancel(json: JSONObject): CapabilityParse {
        val id = json.opt("id")
        if (!isPositiveIntegral(id)) {
            return failure("cancel id must be a positive integer")
        }
        val reason = json.opt("reason")
        val text = if (reason is String && reason.length in 1..200) reason else null
        return CapabilityParse.Ok(CapabilityFrame.Cancel((id as Number).toInt(), text))
    }

    /** JSON 1.5 parses to Double; `toLong()` alone would truncate it to 1. */
    private fun isPositiveIntegral(value: Any?): Boolean {
        val number = value as? Number ?: return false
        val long = number.toLong()
        if (long < 1L || long > Int.MAX_VALUE) return false
        return when (number) {
            is Int, is Long, is Short, is Byte -> true
            else -> number.toDouble() == long.toDouble()
        }
    }

    fun response(id: Int, result: JSONObject): String {
        val frame = JSONObject()
            .put("kind", "response")
            .put("protocolVersion", CapabilityContract.PROTOCOL_VERSION)
            .put("id", id)
            .put("result", result)
        return frame.toString()
    }

    fun error(id: Int?, code: String, message: String, retryable: Boolean = false): String {
        val error = JSONObject()
            .put("code", code)
            .put("message", message.take(500))
            .put("retryable", retryable)
        val frame = JSONObject()
            .put("kind", "error")
            .put("protocolVersion", CapabilityContract.PROTOCOL_VERSION)
            .put(
                "id",
                when {
                    id == null -> JSONObject.NULL
                    else -> id
                },
            )
            .put("error", error)
        return frame.toString()
    }

    fun event(name: String, payload: JSONObject?): String {
        val frame = JSONObject()
            .put("kind", "event")
            .put("protocolVersion", CapabilityContract.PROTOCOL_VERSION)
            .put("event", name)
        if (payload != null) frame.put("payload", payload)
        return frame.toString()
    }

    private fun failure(message: String): CapabilityParse =
        CapabilityParse.Failure(CapabilityContract.ERROR_BAD_REQUEST, message)
}
