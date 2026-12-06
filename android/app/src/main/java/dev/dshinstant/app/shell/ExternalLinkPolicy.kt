package dev.dshinstant.app.shell

import java.net.URI

/**
 * Decides what the shell does with a URL the page tries to navigate to.
 *
 * Only the configured host origin stays inside the WebView; every other `http(s)`
 * destination is handed to the system browser so one host's page can never drive
 * another host's session. `file:`, `javascript:`, `content:`, `data:`, `intent:` and
 * `blob:` are refused outright (acceptance case 5.3.2).
 *
 * Loopback destinations are refused as well — the phone is not a user-chosen host —
 * except for the local runtime the shell itself started: [localOrigin] names that one
 * origin, and it is only accepted while the shell is displaying it (the loading page or
 * the local host's own page), so a remote host's page still cannot probe the device.
 */
object ExternalLinkPolicy {
    sealed interface Decision {
        /** Load inside the WebView: same origin, or a same-document anchor. */
        data object InWebView : Decision

        /** Hand off to the system browser (an explicit user action elsewhere). */
        data class Externally(val url: String) : Decision

        /** Drop on the floor: dangerous or unparseable scheme. */
        data class Blocked(val reason: String) : Decision
    }

    private const val WEB_SCHEME_HTTP = "http"
    private const val WEB_SCHEME_HTTPS = "https"

    fun decide(
        url: String,
        currentOrigin: String?,
        localOrigin: String? = null,
        activeTunnelOrigin: String? = null,
    ): Decision {
        val trimmed = url.trim()
        if (trimmed.isEmpty()) return Decision.Blocked("empty URL")
        if (trimmed.equals("about:blank", ignoreCase = true)) return Decision.InWebView
        if (trimmed.startsWith("javascript:", ignoreCase = true) ||
            trimmed.startsWith("file:", ignoreCase = true) ||
            trimmed.startsWith("content:", ignoreCase = true) ||
            trimmed.startsWith("data:", ignoreCase = true) ||
            trimmed.startsWith("blob:", ignoreCase = true) ||
            trimmed.startsWith("intent:", ignoreCase = true) ||
            trimmed.startsWith("about:", ignoreCase = true)
        ) {
            return Decision.Blocked("scheme is not allowed")
        }

        val uri = try {
            URI(trimmed)
        } catch (_: Exception) {
            return Decision.Blocked("unparseable URL")
        }
        if (!uri.isAbsolute) return Decision.InWebView // a same-document target of the loaded page
        val scheme = uri.scheme?.lowercase() ?: return Decision.Blocked("unparseable URL")
        if (scheme != WEB_SCHEME_HTTP && scheme != WEB_SCHEME_HTTPS) {
            return Decision.Blocked("scheme is not http(s)")
        }

        val current = currentOrigin?.let { runCatching { URI(it) }.getOrNull() }
        // Loopback isolation (Task 04 §2.4 & Task 09 S8):
        // - `127.0.0.1:<port>` belongs exclusively to the local engine while viewing it.
        // - `127.0.1.x:<port>` belongs exclusively to the active tunnel host while viewing it.
        // Neither may navigate to the other or to any other loopback host/port.
        if (isLoopback(uri.host)) {
            val local = localOrigin?.let { runCatching { URI(it) }.getOrNull() }
            val viewingLocal = current == null || (local != null && sameOrigin(current, local))
            if (local != null && viewingLocal && sameOrigin(uri, local)) {
                return Decision.InWebView
            }
            val tunnel = activeTunnelOrigin?.let { runCatching { URI(it) }.getOrNull() }
            val viewingTunnel = current != null && tunnel != null && sameOrigin(current, tunnel)
            if (tunnel != null && viewingTunnel && sameOrigin(uri, tunnel)) {
                return Decision.InWebView
            }
            return Decision.Blocked("loopback addresses are not navigable")
        }
        if (current == null) return Decision.Blocked("no host origin is configured")
        return if (sameOrigin(uri, current)) Decision.InWebView else Decision.Externally(trimmed)
    }

    private fun sameOrigin(left: URI, right: URI): Boolean =
        left.scheme?.lowercase() == right.scheme?.lowercase() &&
            left.host?.lowercase() == right.host?.lowercase() &&
            effectivePort(left) == effectivePort(right)

    private fun isLoopback(host: String?): Boolean {
        val value = host?.lowercase()?.trim('[', ']') ?: return false
        return value == "127.0.0.1" || value == "localhost" || value == "::1" ||
            value.startsWith("127.")
    }

    private fun effectivePort(uri: URI): Int = when {
        uri.port != -1 -> uri.port
        uri.scheme?.lowercase() == WEB_SCHEME_HTTPS -> 443
        else -> 80
    }
}
