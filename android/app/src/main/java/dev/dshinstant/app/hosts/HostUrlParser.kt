package dev.dshinstant.app.hosts

import java.net.URI

/**
 * Turns whatever a user pastes into a persistable origin.
 *
 * Rules (mirrored by `hosts.schema.json`):
 *  * only `http` and `https` survive — `javascript:`, `file:`, `content:`, `data:`,
 *    `intent:` … are rejected before a `URI` is ever constructed for navigation;
 *  * userinfo is rejected outright, because `http://token@host/` would smuggle a
 *    credential into the registry;
 *  * the stored value is `scheme://host[:port]`: path, query and fragment are
 *    dropped, which is what isolates one host's cookies/localStorage from another;
 *  * loopback and wildcard addresses are rejected for a *direct* host — the phone's
 *    own `127.0.0.1` is the reserved local-engine slot, not a remote host
 *    (acceptance case 5.3.2);
 *  * a pasted `?token=` / `?login=` link yields a one-shot navigation URL that the
 *    shell opens once and never persists (D7).
 */
object HostUrlParser {
    /** Same ceiling as the schema's `$defs/origin.maxLength`. */
    const val MAX_ORIGIN_LENGTH: Int = 255

    /** Same ceiling as the schema's `$defs/hostName.maxLength`. */
    const val MAX_NAME_LENGTH: Int = 64

    private val SCHEME_WITH_AUTHORITY = Regex("^([A-Za-z][A-Za-z0-9+.-]*)://")
    private val BARE_SCHEME = Regex("^([A-Za-z][A-Za-z0-9+.-]*):")
    private val HOST_LABEL = Regex("^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$")
    private val IPV6_LITERAL = Regex("^[0-9A-Fa-f:.]+$")

    /** Schemes that are never a host, even when the user omits `//`. */
    private val REJECTED_SCHEMES = setOf(
        "javascript", "file", "content", "data", "blob", "about", "chrome", "intent",
        "mailto", "tel", "sms", "ftp", "ws", "wss", "view-source", "android-app",
    )

    /** @return the origin to persist, or a rejection with a user-facing reason. */
    fun parse(raw: String): HostParseResult {
        val trimmed = raw.trim()
        if (trimmed.isEmpty()) {
            return HostParseResult.Rejected("Enter a host address, for example http://192.168.1.20:3080")
        }
        if (trimmed.length > 2048) {
            return HostParseResult.Rejected("That address is too long")
        }

        val candidate = when {
            SCHEME_WITH_AUTHORITY.containsMatchIn(trimmed) -> trimmed
            else -> {
                val bareScheme = BARE_SCHEME.find(trimmed)?.groupValues?.get(1)?.lowercase()
                if (bareScheme != null && (bareScheme in REJECTED_SCHEMES || bareScheme !in setOf("http", "https"))) {
                    return HostParseResult.Rejected("Only http:// and https:// addresses are supported")
                }
                "http://$trimmed"
            }
        }

        val uri = try {
            URI(candidate)
        } catch (_: Exception) {
            return HostParseResult.Rejected("That is not a valid URL")
        }

        val scheme = uri.scheme?.lowercase()
        if (scheme != "http" && scheme != "https") {
            return HostParseResult.Rejected("Only http:// and https:// addresses are supported")
        }
        if (uri.rawUserInfo != null || uri.rawAuthority?.contains('@') == true) {
            return HostParseResult.Rejected("Remove the username or password from this URL")
        }
        val host = normaliseHost(uri.host) ?: return HostParseResult.Rejected("That URL has no usable host name")

        val explicitPort = uri.port
        val port = when {
            explicitPort == -1 -> defaultPort(scheme)
            explicitPort in 1..65535 -> explicitPort
            else -> return HostParseResult.Rejected("Port must be between 1 and 65535")
        }

        if (isLoopback(host)) {
            return HostParseResult.Rejected(
                "127.0.0.1 / localhost is the reserved local engine slot; add the computer's LAN address instead",
            )
        }

        val renderedHost = if (host.contains(':')) "[$host]" else host
        val keepPort = port != defaultPort(scheme)
        val origin = buildString {
            append(scheme).append("://").append(renderedHost)
            if (keepPort) append(':').append(port)
        }
        if (origin.length > MAX_ORIGIN_LENGTH) {
            return HostParseResult.Rejected("That address is too long")
        }

        val query = uri.rawQuery.orEmpty()
        val fragment = uri.rawFragment.orEmpty()
        val oneShot = if (carriesLogin(query) || carriesLogin(fragment)) candidate else null

        return HostParseResult.Ok(
            origin = origin,
            suggestedName = origin.substringAfter("://").take(MAX_NAME_LENGTH),
            oneShotLoginUrl = oneShot,
        )
    }

    /**
     * Validates a value that is already stored (or arrives from a future writer) and
     * returns its canonical form, or null when it is not a bare origin.
     *
     * Stricter than [parse]: a path, query, fragment or userinfo means the document was
     * tampered with, so the whole registry is rejected instead of silently trimmed.
     */
    fun canonicalOrigin(value: String): String? {
        if (value.length > MAX_ORIGIN_LENGTH) return null
        val uri = try {
            URI(value)
        } catch (_: Exception) {
            return null
        }
        val scheme = uri.scheme?.lowercase() ?: return null
        if (scheme != "http" && scheme != "https") return null
        if (uri.rawUserInfo != null || uri.rawAuthority?.contains('@') == true) return null
        if (!uri.rawPath.isNullOrEmpty() && uri.rawPath != "/") return null
        if (uri.rawQuery != null || uri.rawFragment != null) return null
        val host = normaliseHost(uri.host) ?: return null
        if (isLoopback(host)) return null
        val port = when {
            uri.port == -1 -> defaultPort(scheme)
            uri.port in 1..65535 -> uri.port
            else -> return null
        }
        val renderedHost = if (host.contains(':')) "[$host]" else host
        return buildString {
            append(scheme).append("://").append(renderedHost)
            if (port != defaultPort(scheme)) append(':').append(port)
        }
    }

    /** @return true for `127.0.0.1:3080` and the loopback origin the local slot uses. */
    fun isLoopbackOrigin(value: String): Boolean {
        val uri = try {
            URI(value)
        } catch (_: Exception) {
            return false
        }
        val host = uri.host ?: return false
        return isLoopback(host.lowercase())
    }

    /** A deterministic, schema-valid id seed for a host origin. */
    fun seedId(origin: String): String {
        val host = origin.substringAfter("://").lowercase()
        val slug = host
            .map { if (it.isLetterOrDigit() && it.code < 128) it else '-' }
            .joinToString("")
            .trim('-')
            .replace(Regex("-+"), "-")
        val prefixed = if (slug.firstOrNull()?.isLetter() == true) slug else "h-$slug"
        val trimmed = prefixed.take(32).trim('-')
        return if (trimmed.length >= 3) trimmed else "host-${trimmed.ifEmpty { "x" }}"
    }

    private fun carriesLogin(queryOrFragment: String): Boolean {
        if (queryOrFragment.isEmpty()) return false
        return queryOrFragment.split('&').any { part ->
            val key = part.substringBefore('=').substringBefore('#')
            key == "token" || key == "login"
        }
    }

    private fun defaultPort(scheme: String): Int = if (scheme == "https") 443 else 80

    private fun normaliseHost(rawHost: String?): String? {
        if (rawHost.isNullOrEmpty()) return null
        // java.net.URI keeps the brackets of an IPv6 literal in getHost().
        val unbracketed = rawHost.removeSurrounding("[", "]")
        if (unbracketed.contains('%')) return null // zone-scoped IPv6 needs an interface that a URL cannot carry
        val lower = unbracketed.lowercase().removeSuffix(".")
        if (lower.isEmpty() || lower.length > 253) return null
        if (lower == "*" || lower == "0.0.0.0") return null
        if (lower.contains(':')) {
            if (!IPV6_LITERAL.matches(lower)) return null
            if (lower.count { it == ':' } < 2) return null
            return lower
        }
        val labels = lower.split('.')
        if (labels.any { !HOST_LABEL.matches(it) }) return null
        return lower
    }

    private fun isLoopback(host: String): Boolean {
        if (host == "localhost" || host.endsWith(".localhost")) return true
        if (host == "::" || host == "::1" || host == "0:0:0:0:0:0:0:1") return true
        if (host == "0.0.0.0") return true
        return host.startsWith("127.")
    }
}
