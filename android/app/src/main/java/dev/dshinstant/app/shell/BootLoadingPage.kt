package dev.dshinstant.app.shell

import android.content.Context
import android.webkit.JavascriptInterface
import android.webkit.WebView
import dev.dshinstant.app.runtime.RuntimeState
import org.json.JSONArray
import org.json.JSONObject

/**
 * The loading page task 04 §2.4 requires: a local `assets/boot-loading/` document
 * shown while the runtime is still extracting or Node is still booting, so the
 * user never stares at a white screen.
 *
 * It is loaded with [WebView.loadDataWithBaseURL] from the asset text instead of
 * `file:///android_asset/...`, because the shell keeps `allowFileAccess = false`
 * (see `MainActivity.ensureWebView`): the page is still "from assets", just copied
 * through the app process. The only bridge exposed is [BootBridge], and
 * [detach] removes it before the WebView is switched to the real local host.
 */
internal class BootLoadingPage(private val context: Context) {
    /** Actions the page can trigger; implemented by `MainActivity`. */
    interface Bridge {
        /** User tapped 重试. */
        fun retry()

        /** User tapped 重置运行时. */
        fun reset()

        /** User tapped 安全模式恢复 (task 06 §3). */
        fun recover()

        /** The log panel was opened. */
        fun requestLogs()
    }

    /** Java object the page calls as `window.DshBoot`; only bound while the page is shown. */
    internal class BootBridge(private val bridge: Bridge) {
        @JavascriptInterface
        fun retry() = bridge.retry()

        @JavascriptInterface
        fun reset() = bridge.reset()

        @JavascriptInterface
        fun recover() = bridge.recover()

        @JavascriptInterface
        fun requestLogs() = bridge.requestLogs()
    }

    /** A stable, non-navigable origin so the page counts as a secure context without file access. */
    private val baseUrl: String? = null

    /** Read the page from assets; the file is a single self-contained document. */
    fun load(): String = context.assets.open(ASSET).use { stream -> stream.readBytes().toString(Charsets.UTF_8) }

    /** Stable base URL used for `loadDataWithBaseURL`. */
    fun baseUrl(): String? = baseUrl

    /** Install the bridge before the document runs; call before loading the page. */
    fun attach(webView: WebView, bridge: Bridge) {
        webView.addJavascriptInterface(BootBridge(bridge), BRIDGE_NAME)
    }

    /** Remove the bridge once the page is no longer trusted with control of the runtime. */
    fun detach(webView: WebView) {
        webView.removeJavascriptInterface(BRIDGE_NAME)
    }

    /** Push a state to the page. Must be called on the UI thread. */
    fun pushState(webView: WebView, state: RuntimeState) {
        val payload = encode(state)
        webView.evaluateJavascript(
            "window.DshBootPage && window.DshBootPage.setState(${JSONObject.quote(payload)})",
            null,
        )
    }

    /** Push the log tail to the page. Must be called on the UI thread. */
    fun pushLogs(webView: WebView, lines: List<String>) {
        val array = JSONArray()
        lines.forEach { line -> array.put(line) }
        webView.evaluateJavascript(
            "window.DshBootPage && window.DshBootPage.setLogs(${array})",
            null,
        )
    }

    /** Push a one-line hint to the page. Must be called on the UI thread. */
    fun pushHint(webView: WebView, text: String) {
        webView.evaluateJavascript(
            "window.DshBootPage && window.DshBootPage.setHint(${JSONObject.quote(text)})",
            null,
        )
    }

    /** Encode a [RuntimeState] into the page's small state vocabulary. */
    private fun encode(state: RuntimeState): String {
        val payload = JSONObject()
        when (state) {
            is RuntimeState.Installing -> payload
                .put("state", "installing")
                .put("phase", state.phase.wire)
                .put("progress", state.progress.toDouble())

            is RuntimeState.Installed -> payload
                .put("state", "installed")
                .put("version", state.version)

            RuntimeState.Starting -> payload.put("state", "starting")
            RuntimeState.NotInstalled -> payload.put("state", "not-installed")
            RuntimeState.Stopping -> payload.put("state", "stopping")
            is RuntimeState.Running -> payload
                .put("state", "running")
                .put("host", state.host)
                .put("port", state.port)

            is RuntimeState.Failed -> payload
                .put("state", "failed")
                .put("code", state.code.wire)
                .put("message", state.message)
        }
        return payload.toString()
    }

    private companion object {
        /** Asset path of the page. */
        const val ASSET = "boot-loading/index.html"

        /** Name of the injected bridge, which must match `window.DshBoot` in the page. */
        const val BRIDGE_NAME = "DshBoot"
    }
}
