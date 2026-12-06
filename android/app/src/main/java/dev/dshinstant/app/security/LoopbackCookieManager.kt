package dev.dshinstant.app.security

import android.webkit.CookieManager

/**
 * Isolated WebView cookie injection and cleanup for the local `127.0.0.1` host (Task 05 §2.2).
 *
 * Security invariants:
 * - Before loading `http://127.0.0.1:<port>/`, stale `dsh-android-session` and `dsh-auth-*`
 *   cookies on `127.0.0.1` are expired so old cookies across ephemeral ports never accumulate.
 * - The active credential is always written with `Path=/; HttpOnly; SameSite=Strict` and flushed
 *   before `WebView.loadUrl` runs; `document.cookie` inside WebView cannot read it and it never
 *   appears in the URL.
 * - On host stop or restart, loopback auth cookies are immediately expired and flushed.
 */
class LoopbackCookieManager(
    private val store: CookieStore = AndroidWebViewCookieStore(),
) {
    /** Minimal abstraction over [android.webkit.CookieManager] so JVM unit tests run without Android. */
    interface CookieStore {
        fun getCookie(url: String): String?
        fun setCookie(url: String, value: String)
        fun flush()
    }

    /** Production store backed by the WebView process's singleton [CookieManager]. */
    class AndroidWebViewCookieStore(
        private val manager: CookieManager = CookieManager.getInstance(),
    ) : CookieStore {
        override fun getCookie(url: String): String? = manager.getCookie(url)
        override fun setCookie(url: String, value: String) {
            manager.setCookie(url, value)
        }
        override fun flush() {
            manager.flush()
        }
    }

    /**
     * Clear any stale loopback auth cookies, then inject `dsh-android-session` with
     * `Path=/; HttpOnly; SameSite=Strict` and flush synchronously before loading the page.
     *
     * @returns the clean loopback root URL (`http://127.0.0.1:<port>/`, never carrying a token).
     */
    fun installSessionCookie(host: String, port: Int, credential: CharArray): String {
        val originUrl = loopbackOriginUrl(host, port)
        val secret = String(credential)
        require(HostAuthHandshake.isValidCredential(secret)) {
            "refusing to inject an invalid android session credential"
        }

        clearLoopbackCookies(port)
        val cookieHeader = "${HostAuthHandshake.SESSION_COOKIE_NAME}=$secret; Path=/; HttpOnly; SameSite=Strict"
        store.setCookie(originUrl, cookieHeader)
        store.flush()
        return originUrl
    }

    /**
     * Expire `dsh-android-session` and every `dsh-auth-*` cookie on `127.0.0.1` and flush.
     *
     * Because browsers share cookies across ports on the same hostname (`127.0.0.1`), expiring
     * both the bare loopback origin and the specific port URL prevents stale cookie buildup.
     */
    fun clearLoopbackCookies(port: Int? = null) {
        val urls = buildList {
            add(LOOPBACK_HTTP_BASE)
            add(LOOPBACK_HTTPS_BASE)
            if (port != null && port in 1..65535) {
                add("http://${HostAuthHandshake.LOOPBACK_HOST}:$port/")
            }
        }

        val namesToExpire = LinkedHashSet<String>()
        // Always expire the Android session cookie explicitly (getCookie may omit HttpOnly cookies on some engines).
        namesToExpire.add(HostAuthHandshake.SESSION_COOKIE_NAME)
        for (url in urls) {
            parseCookieNames(store.getCookie(url)).forEach { name ->
                if (isStaleLoopbackAuthCookie(name)) {
                    namesToExpire.add(name)
                }
            }
        }

        for (url in urls) {
            for (name in namesToExpire) {
                store.setCookie(
                    url,
                    "$name=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; SameSite=Strict",
                )
            }
        }
        store.flush()
    }

    /** Build and validate the clean loopback root URL (`http://127.0.0.1:<port>/`). */
    fun loopbackOriginUrl(host: String, port: Int): String {
        require(host == HostAuthHandshake.LOOPBACK_HOST) {
            "loopback cookies may only be installed for ${HostAuthHandshake.LOOPBACK_HOST}, got $host"
        }
        require(port in 1024..65535) {
            "loopback port out of range: $port"
        }
        return "http://${HostAuthHandshake.LOOPBACK_HOST}:$port/"
    }

    companion object {
        private const val LOOPBACK_HTTP_BASE = "http://${HostAuthHandshake.LOOPBACK_HOST}/"
        private const val LOOPBACK_HTTPS_BASE = "https://${HostAuthHandshake.LOOPBACK_HOST}/"
        private const val LEGACY_AUTH_PREFIX = "dsh-auth-"

        /** True when [name] is owned by DSH loopback authentication and should be purged on boot/stop. */
        fun isStaleLoopbackAuthCookie(name: String): Boolean =
            name == HostAuthHandshake.SESSION_COOKIE_NAME || name.startsWith(LEGACY_AUTH_PREFIX)

        /** Extract cookie names from a `CookieManager.getCookie()` header string. */
        fun parseCookieNames(rawHeader: String?): List<String> {
            if (rawHeader.isNullOrBlank()) return emptyList()
            return rawHeader.split(';')
                .mapNotNull { part ->
                    val eq = part.indexOf('=')
                    if (eq <= 0) null else part.substring(0, eq).trim().takeIf { it.isNotEmpty() }
                }
        }
    }
}
