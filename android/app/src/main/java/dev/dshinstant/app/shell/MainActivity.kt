package dev.dshinstant.app.shell

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.app.AlertDialog
import android.app.DownloadManager
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.Message
import android.os.SystemClock
import android.util.Log
import android.view.KeyEvent
import android.view.View
import android.view.ViewGroup
import android.view.WindowInsets
import android.view.WindowInsetsController
import android.view.WindowManager
import android.webkit.CookieManager
import android.webkit.DownloadListener
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.SslErrorHandler
import android.webkit.URLUtil
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.ArrayAdapter
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import dev.dshinstant.app.R
import dev.dshinstant.app.capability.CapabilityHostShellBridge
import dev.dshinstant.app.capability.CapabilityRuntime
import dev.dshinstant.app.hosts.FilesHostStore
import dev.dshinstant.app.hosts.HostController
import dev.dshinstant.app.hosts.HostEntry
import dev.dshinstant.app.hosts.HostRegistryCodec
import dev.dshinstant.app.runtime.AndroidProfile
import dev.dshinstant.app.runtime.RuntimeClient
import dev.dshinstant.app.runtime.RuntimeState
import dev.dshinstant.app.security.HostAuthHandshake
import dev.dshinstant.app.security.LoopbackCookieManager
import dev.dshinstant.app.security.SafeUriPolicy
import dev.dshinstant.app.ui.HostBarView
import dev.dshinstant.app.update.ApkVerifier
import dev.dshinstant.app.update.ReleaseMetadata
import dev.dshinstant.app.update.UpdateCheckResult
import dev.dshinstant.app.update.UpdateInstaller
import dev.dshinstant.app.update.UpdateManager
import dev.dshinstant.app.update.UpdatePolicy
import dev.dshinstant.app.update.UpdateVerificationException
import dev.dshinstant.app.update.VerificationFailureReason
import org.json.JSONObject
import java.io.File
import java.util.concurrent.ConcurrentHashMap
import kotlin.math.roundToInt

/**
 * The shell: one WebView pointed at the selected `dsh web` origin, plus a 40dp host bar.
 *
 * Everything visible inside the viewport belongs to the product. The shell only adds the
 * bar (host name, connectivity dot, reload, host list) and never injects visual patches,
 * so the product's sidebar toggle and composer keep their own positions.
 */
class MainActivity : Activity() {
    private lateinit var hosts: HostController
    private lateinit var bar: HostBarView
    private lateinit var content: FrameLayout
    private var hostListDialog: AlertDialog? = null

    private var web: WebView? = null
    private var currentOrigin: String? = null

    /** The one loopback origin the shell may display for the bundled local runtime. */
    private var localOrigin: String? = null

    /** Dedicated `127.0.1.x:<port>` origin for the currently displayed tunnel host (S8). */
    private var activeTunnelOrigin: String? = null

    /** Live `hostId -> http://127.0.1.x:<port>` origins reported by `dsh-android-remote-hosts`. */
    private val tunnelOrigins = ConcurrentHashMap<String, String>()

    /** Live `hostId -> state` statuses reported by `dsh-android-remote-hosts`. */
    private val tunnelStates = ConcurrentHashMap<String, String>()

    /** Tunnel host waiting for the Node host / remote-hosts plugin to finish booting. */
    @Volatile
    private var pendingHostActivationId: String? = null

    /** Last loopback port allocated by the local runtime, used to purge stale cookies on stop/restart. */
    private var lastLocalPort: Int? = null

    /** Isolated WebView CookieManager wrapper for `127.0.0.1` loopback auth cookies (Task 05 §2.2). */
    private val loopbackCookies by lazy { LoopbackCookieManager() }
    private var pageFailed = false
    private var deviceOnline = true
    private var reloadWhenOnline = false
    private var backProbeInFlight = false

    private var pendingFileCallback: ValueCallback<Array<Uri>>? = null
    private var pendingMediaRequest: PermissionRequest? = null

    private val backRouter = BackRouter()

    /** Mirror of the `:host` service that owns the bundled runtime. */
    private lateinit var runtime: RuntimeClient

    /** GitHub Release self-update checker & SHA-256/signature verifier (Task 11 §2.2). */
    private val updateManager by lazy { UpdateManager(applicationContext) }
    private var pendingVerifiedUpdateApk: File? = null
    private var updateDialog: AlertDialog? = null

    /** Asset-backed page shown while the runtime extracts and Node boots (task 04 §2.4). */
    private val bootPage by lazy { BootLoadingPage(this) }

    /** Whether the WebView currently shows [bootPage] instead of a product origin. */
    private var bootPageVisible = false

    /**
     * One-shot flag set whenever the WebView leaves [bootPage] or switches host origins,
     * consumed in [WebViewClient.onPageFinished] to purge the boot page from back history.
     */
    private var pendingClearHistory = false

    /** Native first-frame placeholder, removed as soon as the WebView exists (task 04 §5.2). */
    private var startupSplash: View? = null

    /** Root container whose background tracks the active Android night mode. */
    private lateinit var rootContainer: LinearLayout

    /** Last applied Android system night-mode flag. */
    private var isDarkTheme: Boolean = false

    /** Whether a trusted frontend plugin currently owns full-bleed edge-to-edge layout. */
    private var immersiveWebMode: Boolean = false

    /** Optional system-bar icon polarity override requested by the active frontend plugin (`true` = dark icons). */
    private var chromeDarkIconsOverride: Boolean? = null

    /** Optional background color override (ARGB) requested by the active frontend plugin to match its backdrop. */
    private var chromeTopColorOverride: Int? = null

    /**
     * Last state the host service reported. The page is reloaded (renderer loss, retry)
     * more often than the service changes state, so the page is re-fed this value when
     * its document finishes loading instead of waiting for the next broadcast.
     */
    private var lastRuntimeState: RuntimeState = RuntimeState.NotInstalled

    /** Actions the loading page can trigger through its JavaScript bridge. */
    private val bootBridge = object : BootLoadingPage.Bridge {
        override fun retry() = runtime.start(profileMode())

        override fun reset() = runtime.reset()

        override fun recover() = runtime.recoverProfile()

        override fun requestLogs() = runtime.requestLogs()
    }

    /** Bidirectional host registry & switch bridge for `dsh-android-remote-hosts` (Task 09). */
    private val hostShellBridge = object : CapabilityHostShellBridge {
        override fun listHosts(): JSONObject {
            val pending = pendingHostActivationId
            if (pending != null) {
                content.post { CapabilityRuntime.publishHostActivate(pending) }
            }
            return JSONObject()
                .put("registryJson", hosts.renderJson())
                .put("selectedHostId", hosts.selectedId() ?: JSONObject.NULL)
                .put("profileMode", profileMode())
        }

        override fun syncHosts(registryJson: String, selectedHostId: String?, hasSelection: Boolean) {
            runOnUiThread {
                runCatching { hosts.syncFromJson(registryJson, selectedHostId, hasSelection) }
            }
        }

        override fun switchToHost(
            hostId: String,
            origin: String?,
            url: String?,
            transportType: String?,
            loopbackIp: String?,
        ): Boolean {
            runOnUiThread {
                if (hostId == "local" || hostId == HostController.LOCAL_ENGINE_ID) {
                    pendingHostActivationId = null
                    openLocalHost()
                    return@runOnUiThread
                }
                val targetUrl = url ?: origin ?: return@runOnUiThread
                val cleanOrigin = (origin ?: targetUrl.substringBefore('?').substringBefore('#')).trimEnd('/')
                val isTunnel = transportType != "direct" && (loopbackIp != null || cleanOrigin.startsWith("http://127.0.1."))
                if (isTunnel) {
                    val hostPart = runCatching { java.net.URI(cleanOrigin).host }.getOrNull().orEmpty()
                    if (!HostRegistryCodec.isTunnelLoopbackIp(hostPart)) return@runOnUiThread
                    tunnelOrigins[hostId] = cleanOrigin
                    tunnelStates[hostId] = "connected"
                    activeTunnelOrigin = cleanOrigin
                } else {
                    activeTunnelOrigin = null
                }
                pendingHostActivationId = null
                hosts.select(hostId)
                bootPageVisible = false
                web?.let { bootPage.detach(it) }
                navigate(targetUrl)
            }
            return true
        }

        override fun notifyTunnelState(
            hostId: String,
            state: String,
            origin: String?,
            loopbackIp: String?,
            message: String?,
        ) {
            tunnelStates[hostId] = state
            if (!origin.isNullOrBlank()) tunnelOrigins[hostId] = origin.trimEnd('/')
            runOnUiThread {
                val viewingThis = hosts.selectedId() == hostId
                when (state) {
                    "connected" -> {
                        if (viewingThis && origin != null) {
                            activeTunnelOrigin = origin.trimEnd('/')
                            if (pageFailed) {
                                pageFailed = false
                                web?.reload()
                            } else {
                                bar.render(hostBarName(), deviceOnline)
                            }
                        }
                    }
                    "reconnecting" -> {
                        if (viewingThis) {
                            bar.render(hostBarName(), false)
                            hosts.findById(hostId)?.let {
                                toast(getString(R.string.host_tunnel_reconnecting, it.name))
                            }
                        }
                    }
                    "error" -> {
                        if (pendingHostActivationId == hostId) pendingHostActivationId = null
                        if (viewingThis || pendingHostActivationId == null) {
                            toast(getString(R.string.host_tunnel_failed, message ?: "connection error"))
                        }
                        if (viewingThis) bar.render(hostBarName(), false)
                    }
                    "disconnected" -> {
                        tunnelOrigins.remove(hostId)
                        if (viewingThis) bar.render(hostBarName(), false)
                    }
                }
            }
        }

        override fun setProfileMode(profileMode: String): String {
            val normalized = AndroidProfile.normalizeProfileName(profileMode)
            saveProfileMode(normalized)
            runOnUiThread {
                val alive = lastRuntimeState is RuntimeState.Running ||
                    lastRuntimeState is RuntimeState.Starting ||
                    lastRuntimeState is RuntimeState.Installing
                if (alive) {
                    loopbackCookies.clearLoopbackCookies(lastLocalPort)
                    localOrigin = null
                    lastLocalPort = null
                    activeTunnelOrigin = null
                    tunnelOrigins.clear()
                    tunnelStates.clear()
                    hosts.selectLocal()
                    showBootPage()
                    runtime.restart(normalized)
                }
            }
            return normalized
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        hosts = HostController(FilesHostStore(this), preferencesSelection())
        when (val load = hosts.load()) {
            is HostController.Load.Recovered -> toast(R.string.toast_registry_recovered)
            is HostController.Load.Ready -> Unit
        }

        isDarkTheme = isNightMode(resources.configuration)
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(surfaceColor(isDarkTheme))
        }
        rootContainer = root
        bar = HostBarView(this).apply {
            layoutParams = LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, dp(40))
            setListener(object : HostBarView.Listener {
                override fun onReload() = reloadHost()
                override fun onHosts() = showHostList()
            })
        }
        content = FrameLayout(this)
        root.addView(bar)
        root.addView(content, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
        setContentView(root)
        applyEdgeToEdge(root)
        applySystemTheme(isDarkTheme)

        observeConnectivity()

        runtime = RuntimeClient(this)
        runtime.onState = { state -> onRuntimeState(state) }
        runtime.onAuthSession = { session ->
            Log.i("DshShell", "local auth session received for ${session.host}:${session.port}; bootPage=$bootPageVisible")
            onLocalAuthSession(session)
        }
        runtime.onLogs = { lines ->
            val view = web
            if (view != null && bootPageVisible) bootPage.pushLogs(view, lines)
        }
        runtime.onProfileRecovered = { backup ->
            toast(
                if (backup == null) {
                    getString(R.string.toast_profile_recovered_no_backup)
                } else {
                    getString(R.string.toast_profile_recovered, backup)
                },
            )
        }
        // Task 08 / 09: the capability server lives in this (UI) process; the Node host in
        // `:host` only dials it. Starting the server never spawns Node.
        CapabilityRuntime.attachHostShellBridge(hostShellBridge)
        CapabilityRuntime.ensureStarted(applicationContext)

        // Task 09 §2.2: shortcut/intent may request jumping straight to a direct host without
        // spawning the local Node host.
        intent?.getStringExtra(EXTRA_HOST_ID)?.let { requestedId ->
            if (requestedId == "local" || requestedId == HostController.LOCAL_ENGINE_ID) {
                hosts.selectLocal()
            } else {
                hosts.select(requestedId)
            }
        }

        // Task 04 §5.2: the first frame is a native skeleton, so the window is never blank,
        // and the WebView (the expensive part of a cold start) is created right after it.
        showStartupSplash()
        content.post { openInitialEntry(savedInstanceState) }

        // Task 11 §2.2: clean up stale cached APKs and run optional throttled startup update check.
        Thread({ updateManager.cleanupStaleUpdates() }, "dsh-update-cleanup").start()
        content.postDelayed(
            {
                if (!isFinishing && !isDestroyed && updateManager.shouldRunStartupCheck()) {
                    runUpdateCheck(
                        feedUrl = UpdatePolicy.OFFICIAL_LATEST_JSON_URL,
                        allowLoopbackHttp = false,
                        silentIfCurrentOrError = true,
                    )
                }
            },
            UpdatePolicy.STARTUP_CHECK_DELAY_MS,
        )
    }

    override fun onResume() {
        super.onResume()
        val pendingApk = pendingVerifiedUpdateApk
        if (pendingApk != null && pendingApk.isFile && UpdateInstaller.canRequestPackageInstalls(this)) {
            pendingVerifiedUpdateApk = null
            UpdateInstaller.launchSystemInstaller(this, pendingApk)
        }
    }

    /** Open whatever the shell was showing: the restored page or the default entry. */
    private fun openInitialEntry(state: Bundle?) {
        if (isFinishing || isDestroyed) return
        if (state == null) {
            val selected = hosts.selected()
            if (selected == null) {
                // Task 04 §2.4: the built-in runtime is the default entry, so a cold start
                // shows its loading page right away and starts Node next to it instead of
                // stopping at the host list. The list stays one tap away in the top bar.
                openLocalHost()
            } else {
                openSelected()
            }
        } else {
            currentOrigin = state.getString(STATE_ORIGIN)
            currentOrigin?.let { origin ->
                bar.render(hostBarName(), true)
                ensureWebView().loadUrl(origin)
            }
        }
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putString(STATE_ORIGIN, currentOrigin)
    }

    override fun onDestroy() {
        CapabilityRuntime.attachHostShellBridge(null)
        pendingFileCallback?.onReceiveValue(null)
        pendingFileCallback = null
        runtime.wipeAuthSession()
        runtime.disconnect()
        (getSystemService(ConnectivityManager::class.java))?.let { manager ->
            runCatching { manager.unregisterNetworkCallback(networkCallback) }
        }
        web?.let { view ->
            content.removeView(view)
            view.destroy()
        }
        web = null
        super.onDestroy()
    }

    // ── WebView lifecycle ────────────────────────────────────────────────────────────

    /**
     * Paint something meaningful in the very first frame.
     *
     * Creating a WebView costs a few hundred milliseconds on a cold start, so the window
     * would otherwise show an empty surface until the asset loading page is ready. This
     * native placeholder is replaced by the WebView in [ensureWebView] (task 04 §5.2).
     */
    private fun showStartupSplash() {
        val spinner = ProgressBar(this).apply {
            isIndeterminate = true
            layoutParams = LinearLayout.LayoutParams(dp(28), dp(28))
        }
        val label = TextView(this).apply {
            text = getString(R.string.boot_splash_text)
            textSize = 15f
            setTextColor(Color.parseColor(if (isDarkTheme) "#A8B0BA" else "#5A5F66"))
            setPadding(0, dp(14), 0, 0)
        }
        val splash = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = android.view.Gravity.CENTER
            setBackgroundColor(surfaceColor(isDarkTheme))
            addView(spinner)
            addView(label)
        }
        startupSplash = splash
        content.addView(
            splash,
            FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT),
        )
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun ensureWebView(): WebView {
        web?.let { return it }
        startupSplash?.let { splash ->
            content.removeView(splash)
            startupSplash = null
        }
        val view = WebView(this)
        view.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            databaseEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            @Suppress("DEPRECATION")
            allowFileAccessFromFileURLs = false
            @Suppress("DEPRECATION")
            allowUniversalAccessFromFileURLs = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            mediaPlaybackRequiresUserGesture = false
            setSupportMultipleWindows(true)
            javaScriptCanOpenWindowsAutomatically = true
            builtInZoomControls = false
            displayZoomControls = false
            textZoom = 100
            userAgentString = "$userAgentString DshInstantShell/1"
            blockNetworkImage = false
            loadsImagesAutomatically = true
        }
        configureWebViewDarkMode(view)
        view.setBackgroundColor(chromeTopColorOverride ?: surfaceColor(isDarkTheme))
        view.overScrollMode = View.OVER_SCROLL_NEVER
        if ((applicationInfo.flags and android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0) {
            WebView.setWebContentsDebuggingEnabled(true)
        }
        CookieManager.getInstance().apply {
            setAcceptCookie(true)
            setAcceptThirdPartyCookies(view, false)
        }
        view.addJavascriptInterface(ShellChromeBridge(), AndroidUiBridge.CHROME_NATIVE_INTERFACE)
        view.webViewClient = shellClient
        view.webChromeClient = shellChrome
        view.setDownloadListener(downloadListener)
        content.addView(view, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        web = view
        return view
    }

    private fun openSelected() {
        val selected = hosts.selected() ?: return
        when (selected) {
            is HostEntry.Direct -> {
                // Task 09 §2.2 / §5.2.2: Direct hosts open straight in WebView WITHOUT connecting
                // or launching the local Node runtime (0 `libdsh_node` processes on cold start).
                hosts.select(selected.id)
                activeTunnelOrigin = null
                bootPageVisible = false
                navigate(selected.origin)
            }
            is HostEntry.SshTunnel, is HostEntry.Custom -> activateTunnelHost(selected)
            is HostEntry.Local -> openLocalHost()
        }
    }

    private fun activateTunnelHost(host: HostEntry) {
        hostListDialog?.dismiss()
        hosts.select(host.id)
        val liveOrigin = tunnelOrigins[host.id]
        if (liveOrigin != null && lastRuntimeState is RuntimeState.Running && tunnelStates[host.id] == "connected") {
            activeTunnelOrigin = liveOrigin
            bootPageVisible = false
            navigate("$liveOrigin/")
            return
        }
        pendingHostActivationId = host.id
        toast(getString(R.string.host_tunnel_connecting, host.name))
        if (lastRuntimeState is RuntimeState.Running) {
            CapabilityRuntime.publishHostActivate(host.id)
        } else {
            showBootPage()
            if (!runtime.isBound) runtime.connect()
            requestNotificationPermission()
            runtime.start(profileMode())
        }
    }

    private fun navigate(url: String, clearHistoryOnLoad: Boolean = false) {
        val view = ensureWebView()
        val nextOrigin = url.substringBefore('?').substringBefore('#')
        val switchedOrigin = currentOrigin == null ||
            currentOrigin!!.trimEnd('/') != nextOrigin.trimEnd('/')
        if (bootPageVisible || clearHistoryOnLoad || switchedOrigin) {
            pendingClearHistory = true
        }
        if (bootPageVisible || switchedOrigin) {
            resetShellChrome()
        }
        if (bootPageVisible) {
            bootPageVisible = false
            bootPage.detach(view)
        }
        backRouter.reset()
        currentOrigin = nextOrigin
        pageFailed = false
        reloadWhenOnline = false
        bar.render(hostBarName(), deviceOnline && !pageFailed)
        Log.i("DshShell", "navigate: loading ${currentOrigin} (sameView=${view === web} attached=${view.isAttachedToWindow})")
        view.loadUrl(url)
        view.postDelayed({ Log.i("DshShell", "navigate: url after 1.5s = ${view.url?.substringBefore('?')?.substringBefore('#')}") }, 1500)
    }

    // ── Local runtime (task 04) ─────────────────────────────────────────────────────

    /**
     * Open the bundled local host.
     *
     * The asset loading page is rendered first and the foreground service is asked to
     * install (cold start) and boot Node at the same time — task 04 §2.4 requires the
     * progress page and the process start to run in parallel instead of serially.
     */
    private fun openLocalHost() {
        hostListDialog?.dismiss()
        hosts.selectLocal()
        activeTunnelOrigin = null
        pendingHostActivationId = null
        val running = localOrigin
        if (running != null && lastRuntimeState is RuntimeState.Running) {
            // The host survived while the user looked at another entry; its login cookie is
            // still in the WebView profile, so the origin is reachable without a new token.
            bootPageVisible = false
            navigate("$running/")
            return
        }
        showBootPage()
        if (!runtime.isBound) runtime.connect()
        requestNotificationPermission()
        runtime.start(profileMode())
    }

    /**
     * Ask for `POST_NOTIFICATIONS` once, on API 33+.
     *
     * The foreground service works without it — the notification is simply invisible,
     * which the service explains with a toast (task 04 §5.3) — so the answer is never
     * needed here and a denial must not block the start.
     */
    private fun requestNotificationPermission() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
        if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED) return
        requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), REQUEST_NOTIFICATIONS)
    }

    /** Show the asset-backed progress page, replacing whatever the WebView displayed. */
    private fun showBootPage() {
        val view = ensureWebView()
        val html = bootPage.load()
        bootPageVisible = true
        pendingClearHistory = true
        currentOrigin = null
        pageFailed = false
        reloadWhenOnline = false
        resetShellChrome()
        bootPage.attach(view, bootBridge)
        bar.render(getString(R.string.host_list_local), deviceOnline)
        view.loadDataWithBaseURL(bootPage.baseUrl(), html, "text/html", "utf-8", null)
        runtime.requestLogs()
    }

    /** Inject the HttpOnly; SameSite=Strict loopback cookie, wipe the in-memory secret, and open the UI. */
    private fun onLocalAuthSession(session: RuntimeClient.LocalAuthSession) {
        val credential = session.copyCredential() ?: return
        val originUrl = try {
            ensureWebView()
            loopbackCookies.installSessionCookie(session.host, session.port, credential)
        } catch (exception: IllegalArgumentException) {
            Log.w("DshShell", "refused invalid local auth session: ${exception.message}")
            return
        } finally {
            HostAuthHandshake.wipe(credential)
            session.wipe()
        }
        lastLocalPort = session.port
        switchToLocalHost(originUrl)
    }

    /** Leave the loading page for the real local origin; the bridge goes away with it. */
    private fun switchToLocalHost(url: String) {
        Log.i("DshShell", "switching to the local host")
        val origin = url.substringBefore('?').trimEnd('/')
        val showingLocal = currentOrigin == null || currentOrigin!!.startsWith(LOOPBACK_PREFIX)
        if (!bootPageVisible && !showingLocal) return
        if (!bootPageVisible && origin == currentOrigin?.trimEnd('/') && !pageFailed) return
        bootPageVisible = false
        localOrigin = origin
        val view = ensureWebView()
        bootPage.detach(view)
        navigate("$origin/", clearHistoryOnLoad = true)
    }

    /** Push runtime state to the loading page and switch to the product once it is reachable. */
    private fun onRuntimeState(state: RuntimeState) {
        lastRuntimeState = state
        val view = web
        if (view != null && bootPageVisible) bootPage.pushState(view, state)
        when (state) {
            is RuntimeState.Running -> {
                localOrigin = "http://${state.host}:${state.port}"
                lastLocalPort = state.port
                val session = runtime.authSession
                Log.i("DshShell", "state running on ${state.host}:${state.port}; sessionPending=${session != null}")
                val pending = pendingHostActivationId
                if (pending != null) {
                    CapabilityRuntime.publishHostActivate(pending)
                }
                if (session != null) {
                    onLocalAuthSession(session)
                } else if (pageFailed && currentOrigin?.startsWith(LOOPBACK_PREFIX) == true) {
                    switchToLocalHost("${localOrigin}/")
                }
            }

            RuntimeState.Starting,
            RuntimeState.Stopping,
            RuntimeState.NotInstalled,
            is RuntimeState.Installed,
            -> {
                loopbackCookies.clearLoopbackCookies(lastLocalPort)
                if (state !is RuntimeState.Starting) {
                    localOrigin = null
                    lastLocalPort = null
                }
            }

            is RuntimeState.Failed -> {
                loopbackCookies.clearLoopbackCookies(lastLocalPort)
                toast(state.message)
            }

            else -> Unit
        }
    }

    private fun reloadHost() {
        val view = ensureWebView()
        if (bootPageVisible) {
            showBootPage()
            return
        }
        when {
            currentOrigin == null -> showHostList()
            !BackRouter.isProductUrl(view.url) -> navigate(currentOrigin!!, clearHistoryOnLoad = true)
            else -> {
                pageFailed = false
                reloadWhenOnline = false
                bar.render(hostBarName(), deviceOnline)
                view.reload()
            }
        }
    }

    private fun openExternally(url: String) {
        try {
            startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
        } catch (_: ActivityNotFoundException) {
            toast(R.string.toast_no_browser)
        }
    }

    private val shellClient = object : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            return when (
                val decision = ExternalLinkPolicy.decide(
                    request.url.toString(),
                    currentOrigin,
                    localOrigin,
                    activeTunnelOrigin,
                )
            ) {
                is ExternalLinkPolicy.Decision.InWebView -> false
                is ExternalLinkPolicy.Decision.Externally -> {
                    openExternally(decision.url)
                    true
                }
                is ExternalLinkPolicy.Decision.Blocked -> {
                    toast(R.string.toast_blocked_link)
                    true
                }
            }
        }

        override fun onPageStarted(view: WebView, url: String?, favicon: android.graphics.Bitmap?) {
            Log.i("DshShell", "page started: ${url?.substringBefore('?')}")
            pageFailed = false
            lastViewportSignature = null
            bar.render(hostBarName(), deviceOnline)
            installChromeBridgeShim(view, url)
        }

        override fun onPageCommitVisible(view: WebView, url: String?) {
            installChromeBridgeShim(view, url)
        }

        override fun onPageFinished(view: WebView, url: String?) {
            if (!pageFailed) bar.render(hostBarName(), deviceOnline)
            if (bootPageVisible) {
                // The page may have finished loading after the service already published a
                // state (a failure during the first extraction is normal), and evaluateJavascript
                // before the document is ready is dropped silently.
                bootPage.pushState(view, lastRuntimeState)
                runtime.requestLogs()
            } else if (!BackRouter.isProductUrl(url)) {
                // Safety net: if history navigation ever lands back on a stale in-memory boot
                // document while a real product origin is active, pull the WebView straight back.
                val target = currentOrigin ?: localOrigin?.let { "$it/" }
                if (!pendingClearHistory && !pageFailed && !BackRouter.isProductUrl(view.url) && target != null) {
                    Log.w("DshShell", "recovered stale non-product document ($url) back to $target")
                    navigate(target, clearHistoryOnLoad = true)
                    return
                }
            } else if (pendingClearHistory) {
                view.clearHistory()
                pendingClearHistory = false
            }
            if (!bootPageVisible && !pageFailed) {
                installChromeBridgeShim(view, url ?: view.url)
            }
            // A fresh document means the plugin has just installed: re-report the geometry.
            lastViewportSignature = null
            pushPageViewport(view)
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            if (!request.isForMainFrame) return
            Log.i("DshShell", "page error ${error.errorCode} (${error.description}) ${request.url.toString().substringBefore('?')}")
            // The loading page is in-memory data and never returns a main-frame network error.
            if (bootPageVisible) return
            pageFailed = true
            reloadWhenOnline = true
            resetShellChrome()
            bar.render(hostBarName(), false)
        }

        override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, error: android.net.http.SslError) {
            handler.cancel()
            toast(R.string.toast_ssl_error)
        }

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            recoverRenderer()
            return true
        }
    }

    /**
     * A crashed renderer must not take the shell down (5.3.3). The dead WebView is detached
     * and destroyed, then a fresh one reloads the same origin, keeping the WebView profile
     * and therefore the HttpOnly login cookie.
     */
    private fun recoverRenderer() {
        val dead = web ?: return
        content.removeView(dead)
        dead.destroy()
        web = null
        toast(R.string.toast_renderer_restarted)
        content.postDelayed({
            if (isFinishing || isDestroyed) return@postDelayed
            ensureWebView()
            if (bootPageVisible) {
                // The loading page lives in memory, so it has to be re-rendered by hand.
                showBootPage()
            } else {
                currentOrigin?.let { origin -> web?.loadUrl(origin) }
            }
        }, RENDERER_RESTART_DELAY_MS)
    }

    private val shellChrome = object : WebChromeClient() {
        override fun onShowFileChooser(
            view: WebView,
            callback: ValueCallback<Array<Uri>>,
            params: FileChooserParams,
        ): Boolean {
            pendingFileCallback?.onReceiveValue(null)
            pendingFileCallback = callback
            val intent = Intent(Intent.ACTION_GET_CONTENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                type = "*/*"
                val accepted = params.acceptTypes?.filter { it.isNotBlank() && it != "*/*" }.orEmpty()
                if (accepted.isNotEmpty()) putExtra(Intent.EXTRA_MIME_TYPES, accepted.toTypedArray())
                putExtra(Intent.EXTRA_ALLOW_MULTIPLE, params.mode == FileChooserParams.MODE_OPEN_MULTIPLE)
            }
            return try {
                startActivityForResult(Intent.createChooser(intent, null), REQUEST_FILE)
                true
            } catch (_: ActivityNotFoundException) {
                pendingFileCallback = null
                callback.onReceiveValue(null)
                false
            }
        }

        override fun onPermissionRequest(request: PermissionRequest) {
            val wanted = request.resources.toSet()
            val needed = buildList {
                if (PermissionRequest.RESOURCE_AUDIO_CAPTURE in wanted) add(Manifest.permission.RECORD_AUDIO)
                if (PermissionRequest.RESOURCE_VIDEO_CAPTURE in wanted) add(Manifest.permission.CAMERA)
            }
            if (needed.isEmpty()) {
                request.deny()
                return
            }
            val missing = needed.filter { checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }
            if (missing.isEmpty()) {
                request.grant(request.resources)
            } else {
                pendingMediaRequest = request
                requestPermissions(missing.toTypedArray(), REQUEST_MEDIA)
            }
        }

        override fun onPermissionRequestCanceled(request: PermissionRequest) {
            if (pendingMediaRequest === request) pendingMediaRequest = null
        }

        override fun onJsAlert(view: WebView, url: String?, message: String?, result: android.webkit.JsResult): Boolean {
            AlertDialog.Builder(this@MainActivity)
                .setMessage(message)
                .setPositiveButton(android.R.string.ok) { _, _ -> result.confirm() }
                .setOnCancelListener { result.cancel() }
                .show()
            return true
        }

        override fun onJsConfirm(view: WebView, url: String?, message: String?, result: android.webkit.JsResult): Boolean {
            AlertDialog.Builder(this@MainActivity)
                .setMessage(message)
                .setPositiveButton(android.R.string.ok) { _, _ -> result.confirm() }
                .setNegativeButton(android.R.string.cancel) { _, _ -> result.cancel() }
                .setOnCancelListener { result.cancel() }
                .show()
            return true
        }

        override fun onJsPrompt(
            view: WebView,
            url: String?,
            message: String?,
            defaultValue: String?,
            result: android.webkit.JsPromptResult,
        ): Boolean {
            val input = EditText(this@MainActivity).apply { setText(defaultValue.orEmpty()) }
            AlertDialog.Builder(this@MainActivity)
                .setMessage(message)
                .setView(input)
                .setPositiveButton(android.R.string.ok) { _, _ -> result.confirm(input.text.toString()) }
                .setNegativeButton(android.R.string.cancel) { _, _ -> result.cancel() }
                .setOnCancelListener { result.cancel() }
                .show()
            return true
        }

        /** `target=_blank` never opens a second WebView: whatever it loads goes to the browser. */
        override fun onCreateWindow(
            view: WebView,
            isDialog: Boolean,
            isUserGesture: Boolean,
            resultMsg: Message,
        ): Boolean {
            val transport = resultMsg.obj as? WebView.WebViewTransport ?: return false
            val opener = WebView(this@MainActivity)
            opener.webViewClient = object : WebViewClient() {
                override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
                    view.destroy()
                    openExternally(request.url.toString())
                    return true
                }
            }
            transport.webView = opener
            resultMsg.sendToTarget()
            return true
        }
    }

    private val downloadListener = DownloadListener { url, userAgent, contentDisposition, mimeType, _ ->
        if (!url.startsWith("http://") && !url.startsWith("https://")) {
            toast(R.string.toast_download_failed)
            return@DownloadListener
        }
        val request = DownloadManager.Request(Uri.parse(url)).apply {
            setMimeType(mimeType)
            setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
            addRequestHeader("Cookie", CookieManager.getInstance().getCookie(url).orEmpty())
            addRequestHeader("User-Agent", userAgent.orEmpty())
            val name = URLUtil.guessFileName(url, contentDisposition, mimeType).replace('/', '_')
            setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, File(name).name)
        }
        try {
            (getSystemService(DownloadManager::class.java))?.enqueue(request)
            toast(R.string.toast_download_started)
        } catch (_: Exception) {
            toast(R.string.toast_download_failed)
        }
    }

    // ── Back gesture ────────────────────────────────────────────────────────────────

    @Deprecated("Predicted back is opted out in the manifest; the legacy callback is the one we get.")
    override fun onBackPressed() {
        val view = web
        if (view == null) {
            super.onBackPressed()
            return
        }
        if (bootPageVisible) {
            // Leaving the progress page must not stop the host: the service keeps installing.
            bootPageVisible = false
            bar.render(null, deviceOnline)
            showHostList()
            return
        }
        if (backProbeInFlight) return
        backProbeInFlight = true
        // The Android UI plugin owns the in-page back stack when it is active; it answers
        // through __DSH_ANDROID_BACK__ and consumes at most one layer per press. Pages
        // without the plugin (any original host) fall through to the probe below.
        view.evaluateJavascript(AndroidUiBridge.BACK_PROBE) { pluginRaw ->
            if (isFinishing || isDestroyed) {
                backProbeInFlight = false
                return@evaluateJavascript
            }
            if (AndroidUiBridge.consumed(pluginRaw)) {
                backProbeInFlight = false
                return@evaluateJavascript
            }
            view.evaluateJavascript(OverlayProbe.PROBE) { raw ->
                backProbeInFlight = false
                if (isFinishing || isDestroyed) return@evaluateJavascript
                val overlay = OverlayProbe.parse(raw)
                val recoverableOrigin = currentOrigin ?: localOrigin?.let { "$it/" }
                when (
                    backRouter.press(
                        overlay = overlay,
                        canGoBack = view.canGoBack(),
                        currentUrl = view.url,
                        previousUrl = previousHistoryUrl(view),
                        hasRecoverableOrigin = recoverableOrigin != null,
                    )
                ) {
                    is BackRouter.Step.Escape -> dispatchEscape(view)
                    is BackRouter.Step.CloseDrawer -> view.evaluateJavascript(OverlayProbe.CLOSE_DRAWER, null)
                    is BackRouter.Step.WebBack -> view.goBack()
                    is BackRouter.Step.RecoverOrigin -> {
                        if (recoverableOrigin != null) {
                            navigate(recoverableOrigin, clearHistoryOnLoad = true)
                        } else if (backRouter.leavesToHostList(hosts.hosts().size)) {
                            showHostList()
                        } else {
                            finish()
                        }
                    }
                    is BackRouter.Step.ConfirmAgain -> toast(
                        if (hosts.hosts().size > 1) R.string.toast_back_again_hosts else R.string.toast_back_again_exit,
                    )
                    is BackRouter.Step.Leave ->
                        if (backRouter.leavesToHostList(hosts.hosts().size)) showHostList() else finish()
                }
            }
        }
    }

    private fun previousHistoryUrl(view: WebView): String? {
        val history = view.copyBackForwardList()
        val previousIndex = history.currentIndex - 1
        if (previousIndex < 0) return null
        return history.getItemAtIndex(previousIndex)?.url
    }

    private fun dispatchEscape(view: WebView) {
        view.requestFocus()
        val now = SystemClock.uptimeMillis()
        view.dispatchKeyEvent(KeyEvent(now, now, KeyEvent.ACTION_DOWN, KeyEvent.KEYCODE_ESCAPE, 0))
        view.dispatchKeyEvent(KeyEvent(now, now, KeyEvent.ACTION_UP, KeyEvent.KEYCODE_ESCAPE, 0))
    }

    // ── Android UI plugin bridge ────────────────────────────────────────────────────

    private var lastViewportSignature: String? = null

    /**
     * Pushes the geometry of this view to the page's `@dsh-instant/dsh-android-ui`
     * sink. The page never reads Android state itself: the shell reports raw system
     * bar/cutout insets, the IME height and the CSS viewport height converted into
     * CSS pixels (a WebView maps 1 CSS px to 1 dp), and the plugin turns them into
     * its own custom properties. Redundant pushes are skipped so an IME animation
     * does not evaluate a script on every frame.
     */
    @Suppress("DEPRECATION")
    private fun pushPageViewport(view: WebView) {
        if (view.width <= 0 || view.height <= 0) return
        val density = resources.displayMetrics.density.takeIf { it > 0f } ?: 1f
        fun cssPx(physicalPx: Int): Int = (physicalPx / density).roundToInt()
        val viewportHeight = cssPx(view.height)
        var insetTop = 0
        var insetRight = 0
        var insetBottom = 0
        var insetLeft = 0
        val windowInsets = view.rootWindowInsets
        if (windowInsets != null) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                val bars = windowInsets.getInsets(
                    WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout(),
                )
                insetTop = bars.top
                insetRight = bars.right
                insetBottom = bars.bottom
                insetLeft = bars.left
            } else {
                run {
                    insetTop = windowInsets.systemWindowInsetTop
                    insetRight = windowInsets.systemWindowInsetRight
                    insetBottom = windowInsets.systemWindowInsetBottom
                    insetLeft = windowInsets.systemWindowInsetLeft
                }
            }
        }
        val visibleFrame = android.graphics.Rect()
        view.getWindowVisibleDisplayFrame(visibleFrame)
        val imeHeight = maxOf(0, view.rootView.height - visibleFrame.bottom)
        val signature = "$insetTop/$insetRight/$insetBottom/$insetLeft/$imeHeight/$viewportHeight"
        if (signature == lastViewportSignature) return
        lastViewportSignature = signature
        view.evaluateJavascript(
            AndroidUiBridge.viewportScript(
                cssPx(insetTop),
                cssPx(insetRight),
                cssPx(insetBottom),
                cssPx(insetLeft),
                cssPx(imeHeight),
                viewportHeight,
            ),
            null,
        )
    }

    // ── Host list UI ────────────────────────────────────────────────────────────────

    private fun showHostList() {
        hostListDialog?.dismiss()
        val stored = hosts.hosts()
        val labels = mutableListOf<String>()
        val modeBadge = if (profileMode() == AndroidProfile.CLIENT_PROFILE_NAME) {
            getString(R.string.host_list_local_client_mode)
        } else {
            getString(R.string.host_list_local_ready)
        }
        val viewingLocal = bootPageVisible || currentOrigin?.startsWith(LOOPBACK_PREFIX) == true
        labels += buildString {
            append("${getString(R.string.host_list_local)} · $modeBadge")
            if (viewingLocal) append("  ·  ${getString(R.string.host_list_current)}")
        }
        for (host in stored) {
            val tag = when (host) {
                is HostEntry.SshTunnel -> " [SSH ${host.loopbackIp}]"
                is HostEntry.Custom -> " [${host.transportType}]"
                else -> ""
            }
            labels += if (!viewingLocal && host.id == hosts.selected()?.id) {
                "${host.name}$tag  ·  ${getString(R.string.host_list_current)}"
            } else {
                "${host.name}$tag"
            }
        }
        if (stored.isEmpty()) {
            labels += getString(R.string.host_list_empty)
        }
        val profileToggleRow = labels.size
        labels += if (profileMode() == AndroidProfile.CLIENT_PROFILE_NAME) {
            getString(R.string.host_list_switch_profile_full)
        } else {
            getString(R.string.host_list_switch_profile_client)
        }
        // 通知被拒时（本机默认如此）通知栏里就没有停止入口，所以宿主活着时列表里也要能重启或停止。
        val hostAlive = lastRuntimeState.let {
            it is RuntimeState.Running || it is RuntimeState.Starting || it is RuntimeState.Installing
        }
        val restartRow = if (hostAlive) {
            labels += getString(R.string.host_list_local_restart)
            labels.lastIndex
        } else {
            -1
        }
        val stopRow = if (hostAlive) {
            labels += getString(R.string.host_list_local_stop)
            labels.lastIndex
        } else {
            -1
        }
        val updateRow = labels.size
        labels += getString(R.string.update_menu_row, ApkVerifier.installedVersionName(this))

        val dialog = AlertDialog.Builder(this)
            .setTitle(R.string.host_list_title)
            .setAdapter(ArrayAdapter(this, android.R.layout.simple_list_item_1, labels)) { _, which ->
                when {
                    which == updateRow -> {
                        hostListDialog?.dismiss()
                        runUpdateCheck(
                            feedUrl = UpdatePolicy.OFFICIAL_LATEST_JSON_URL,
                            allowLoopbackHttp = false,
                            silentIfCurrentOrError = false,
                        )
                    }

                    which == profileToggleRow -> {
                        hostListDialog?.dismiss()
                        val nextMode = if (profileMode() == AndroidProfile.CLIENT_PROFILE_NAME) {
                            AndroidProfile.PROFILE_NAME
                        } else {
                            AndroidProfile.CLIENT_PROFILE_NAME
                        }
                        saveProfileMode(nextMode)
                        loopbackCookies.clearLoopbackCookies(lastLocalPort)
                        localOrigin = null
                        lastLocalPort = null
                        activeTunnelOrigin = null
                        tunnelOrigins.clear()
                        tunnelStates.clear()
                        hosts.selectLocal()
                        showBootPage()
                        if (!runtime.isBound) runtime.connect()
                        requestNotificationPermission()
                        runtime.restart(nextMode)
                    }

                    which == restartRow -> {
                        hostListDialog?.dismiss()
                        Log.i("DshShell", "host list: restart requested")
                        loopbackCookies.clearLoopbackCookies(lastLocalPort)
                        localOrigin = null
                        lastLocalPort = null
                        activeTunnelOrigin = null
                        tunnelOrigins.clear()
                        tunnelStates.clear()
                        showBootPage()
                        runtime.restart(profileMode())
                    }

                    which == stopRow -> {
                        hostListDialog?.dismiss()
                        Log.i("DshShell", "host list: stop requested")
                        loopbackCookies.clearLoopbackCookies(lastLocalPort)
                        localOrigin = null
                        lastLocalPort = null
                        activeTunnelOrigin = null
                        tunnelOrigins.clear()
                        tunnelStates.clear()
                        runtime.stop()
                    }

                    which == 0 -> openLocalHost()
                    else -> {
                        val host = stored.getOrNull(which - 1) ?: return@setAdapter
                        selectHost(host)
                    }
                }
            }
            .setPositiveButton(R.string.host_list_add) { _, _ -> showAddHostDialog() }
            .setNegativeButton(R.string.action_cancel, null)
            .create()
        dialog.setOnShowListener {
            dialog.listView.setOnItemLongClickListener { _, _, position, _ ->
                val host = stored.getOrNull(position - 1) ?: return@setOnItemLongClickListener false
                confirmRemove(host)
                true
            }
        }
        hostListDialog = dialog
        dialog.show()
    }

    private fun clearShellToEmptyState() {
        currentOrigin = null
        pageFailed = false
        reloadWhenOnline = false
        web?.let { view ->
            content.removeView(view)
            view.destroy()
        }
        web = null
        bar.render(null, deviceOnline)
    }

    private fun selectHost(host: HostEntry) {
        when (host) {
            is HostEntry.Direct -> {
                if (hosts.select(host.id)) {
                    activeTunnelOrigin = null
                    bootPageVisible = false
                    bar.render(host.name, deviceOnline)
                    navigate(host.origin)
                }
            }
            is HostEntry.SshTunnel, is HostEntry.Custom -> activateTunnelHost(host)
            is HostEntry.Local -> openLocalHost()
        }
    }

    private fun confirmRemove(host: HostEntry) {
        AlertDialog.Builder(this)
            .setTitle(R.string.host_remove_title)
            .setMessage(getString(R.string.host_remove_message, host.name))
            .setPositiveButton(R.string.host_remove_confirm) { _, _ ->
                hosts.remove(host.id)
                toast(getString(R.string.toast_host_removed, host.name))
                hostListDialog?.dismiss()
                if (hosts.selected() == null) {
                    clearShellToEmptyState()
                } else if (hosts.selected()?.id != host.id) {
                    openSelected()
                }
                showHostList()
            }
            .setNegativeButton(R.string.action_cancel, null)
            .show()
    }

    /**
     * The [HostUrlParser] keeps its reasons in English diagnostics so the pure JVM parser stays
     * free of Android resources; the dialog translates the known ones for the phone UI.
     */
    private fun localizedHostError(reason: String): String = when {
        reason.startsWith("Enter a host address") -> getString(R.string.host_add_empty)
        reason.startsWith("That address is too long") -> getString(R.string.host_add_too_long)
        reason.startsWith("Only http:// and https://") -> getString(R.string.host_add_scheme)
        reason.startsWith("Remove the username") -> getString(R.string.host_add_userinfo)
        reason.startsWith("That URL has no usable host") -> getString(R.string.host_add_no_host)
        reason.startsWith("Port must be") -> getString(R.string.host_add_port)
        reason.contains("reserved local engine slot") -> getString(R.string.host_add_loopback)
        reason.startsWith("At most") -> getString(R.string.host_add_limit)
        reason.startsWith("That is not a valid URL") -> getString(R.string.host_add_invalid)
        else -> reason
    }

    private fun showAddHostDialog() {
        val input = EditText(this).apply {
            hint = getString(R.string.host_add_hint)
            inputType = android.text.InputType.TYPE_CLASS_TEXT or android.text.InputType.TYPE_TEXT_VARIATION_URI
            setSingleLine()
        }
        val errorText = TextView(this).apply {
            textSize = 12f
            setTextColor(Color.parseColor("#D93025"))
            visibility = View.GONE
            setPadding(0, dp(6), 0, 0)
        }
        val container = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), dp(8), dp(20), 0)
            addView(input)
            addView(errorText)
            addView(TextView(this@MainActivity).apply {
                text = getString(R.string.host_add_help)
                textSize = 12f
                setTextColor(Color.parseColor("#5F6368"))
                setPadding(0, dp(8), 0, 0)
            })
        }
        val dialog = AlertDialog.Builder(this)
            .setTitle(R.string.host_add_title)
            .setView(container)
            .setPositiveButton(R.string.host_add_confirm, null)
            .setNegativeButton(R.string.action_cancel, null)
            .create()
        dialog.setOnShowListener {
            dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener {
                when (val result = hosts.addDirect(input.text.toString())) {
                    is HostController.Add.Rejected -> {
                        val reason = if (input.text.isNullOrBlank()) {
                            getString(R.string.host_add_empty)
                        } else {
                            localizedHostError(result.reason)
                        }
                        input.error = null
                        errorText.text = reason
                        errorText.visibility = View.VISIBLE
                        input.requestFocus()
                    }
                    is HostController.Add.Added -> {
                        dialog.dismiss()
                        toast(getString(R.string.toast_host_added, result.entry.name))
                        bar.render(result.entry.name, deviceOnline)
                        navigate(result.oneShotLoginUrl ?: result.entry.origin)
                    }
                }
            }
        }
        dialog.show()
        input.requestFocus()
        dialog.window?.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_STATE_VISIBLE)
    }

    // ── Connectivity ────────────────────────────────────────────────────────────────

    private fun observeConnectivity() {
        val manager = getSystemService(ConnectivityManager::class.java) ?: return
        deviceOnline = manager.getNetworkCapabilities(manager.activeNetwork)
            ?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) == true
        runCatching { manager.registerDefaultNetworkCallback(networkCallback) }
    }

    private val networkCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            val manager = getSystemService(ConnectivityManager::class.java)
            val caps = manager?.getNetworkCapabilities(network)
            val transport = when {
                caps?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true -> "wifi"
                caps?.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) == true -> "cellular"
                caps?.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) == true -> "ethernet"
                else -> "other"
            }
            CapabilityRuntime.publishNetworkChanged(online = true, transport = transport)
            runOnUiThread {
                deviceOnline = true
                bar.render(hostBarName(), !pageFailed)
                if (reloadWhenOnline) {
                    reloadWhenOnline = false
                    web?.reload()
                }
            }
        }

        override fun onLost(network: Network) {
            val manager = getSystemService(ConnectivityManager::class.java)
            val stillOnline = manager?.getNetworkCapabilities(manager.activeNetwork)
                ?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) == true
            CapabilityRuntime.publishNetworkChanged(online = stillOnline)
            runOnUiThread {
                deviceOnline = stillOnline
                bar.render(hostBarName(), stillOnline && !pageFailed)
            }
        }
    }

    // ── Chrome, insets ──────────────────────────────────────────────────────────────

    @Suppress("DEPRECATION")
    private fun applyEdgeToEdge(root: View) {
        window.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS)
        window.statusBarColor = Color.TRANSPARENT
        window.navigationBarColor = Color.TRANSPARENT
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            window.setDecorFitsSystemWindows(false)
        }
        applySystemBarsAppearance(isDarkTheme)

        root.setOnApplyWindowInsetsListener { view, insets ->
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                val bars = insets.getInsets(
                    WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout(),
                )
                val ime = insets.getInsets(WindowInsets.Type.ime())
                if (immersiveWebMode) {
                    view.setPadding(0, 0, 0, ime.bottom)
                } else {
                    view.setPadding(bars.left, bars.top, bars.right, maxOf(bars.bottom, ime.bottom))
                }
            } else {
                @Suppress("DEPRECATION")
                if (immersiveWebMode) {
                    val imeBottom = maxOf(0, insets.systemWindowInsetBottom - insets.stableInsetBottom)
                    view.setPadding(0, 0, 0, imeBottom)
                } else {
                    view.setPadding(
                        insets.systemWindowInsetLeft,
                        insets.systemWindowInsetTop,
                        insets.systemWindowInsetRight,
                        insets.systemWindowInsetBottom,
                    )
                }
            }
            // The content is padded now; report the resulting geometry after the next layout
            // pass so the page sees the size it actually has.
            view.post { web?.let { page -> pushPageViewport(page) } }
            insets
        }
        root.requestApplyInsets()
    }

    /**
     * Native `@JavascriptInterface` behind `window.__DSH_ANDROID_CHROME__`.
     * Only trusted product origins may toggle immersive edge-to-edge mode, hide the
     * host bar, or adjust system-bar icon polarity; calls from untrusted documents
     * or malformed payloads are dropped silently.
     */
    private inner class ShellChromeBridge {
        @JavascriptInterface
        fun configure(rawJson: String?) {
            val config = AndroidUiBridge.parseChromeConfig(rawJson) ?: return
            runOnUiThread {
                if (isFinishing || isDestroyed) return@runOnUiThread
                if (!AndroidUiBridge.isTrustedChromeUrl(
                        url = web?.url,
                        currentOrigin = currentOrigin,
                        localOrigin = localOrigin,
                        activeTunnelOrigin = activeTunnelOrigin,
                        bootPageVisible = bootPageVisible,
                    )
                ) {
                    return@runOnUiThread
                }
                applyShellChrome(config)
            }
        }

        @JavascriptInterface
        fun reset() {
            runOnUiThread {
                if (isFinishing || isDestroyed) return@runOnUiThread
                if (!AndroidUiBridge.isTrustedChromeUrl(
                        url = web?.url,
                        currentOrigin = currentOrigin,
                        localOrigin = localOrigin,
                        activeTunnelOrigin = activeTunnelOrigin,
                        bootPageVisible = bootPageVisible,
                    )
                ) {
                    return@runOnUiThread
                }
                resetShellChrome()
            }
        }
    }

    private fun installChromeBridgeShim(view: WebView, url: String?) {
        if (!AndroidUiBridge.isTrustedChromeUrl(
                url = url,
                currentOrigin = currentOrigin,
                localOrigin = localOrigin,
                activeTunnelOrigin = activeTunnelOrigin,
                bootPageVisible = bootPageVisible,
            )
        ) {
            return
        }
        view.evaluateJavascript(AndroidUiBridge.CHROME_SHIM_SCRIPT, null)
    }

    @Suppress("DEPRECATION")
    private fun applyShellChrome(config: AndroidUiBridge.ChromeConfig) {
        immersiveWebMode = config.immersiveSystemBars
        chromeDarkIconsOverride = config.darkIcons
        chromeTopColorOverride = config.topColorArgb
        if (::bar.isInitialized) {
            bar.visibility = if (config.hideHostBar) View.GONE else View.VISIBLE
        }
        val bg = chromeTopColorOverride ?: surfaceColor(isDarkTheme)
        if (::rootContainer.isInitialized) rootContainer.setBackgroundColor(bg)
        web?.setBackgroundColor(bg)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            window.isStatusBarContrastEnforced = !(config.immersiveSystemBars && config.transparentStatusBar)
            window.isNavigationBarContrastEnforced = !(config.immersiveSystemBars && config.transparentNavigationBar)
        }
        val barsDark = chromeDarkIconsOverride?.let { !it } ?: isDarkTheme
        applySystemBarsAppearance(barsDark)
        lastViewportSignature = null
        if (::rootContainer.isInitialized) {
            rootContainer.requestApplyInsets()
            rootContainer.post { web?.let { page -> pushPageViewport(page) } }
        }
    }

    @Suppress("DEPRECATION")
    private fun resetShellChrome() {
        val changed = immersiveWebMode ||
            chromeDarkIconsOverride != null ||
            chromeTopColorOverride != null ||
            (::bar.isInitialized && bar.visibility != View.VISIBLE)
        immersiveWebMode = false
        chromeDarkIconsOverride = null
        chromeTopColorOverride = null
        if (::bar.isInitialized) bar.visibility = View.VISIBLE
        val bg = surfaceColor(isDarkTheme)
        if (::rootContainer.isInitialized) rootContainer.setBackgroundColor(bg)
        web?.setBackgroundColor(bg)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            window.isStatusBarContrastEnforced = true
            window.isNavigationBarContrastEnforced = true
        }
        applySystemBarsAppearance(isDarkTheme)
        if (changed && ::rootContainer.isInitialized) {
            lastViewportSignature = null
            rootContainer.requestApplyInsets()
            rootContainer.post { web?.let { page -> pushPageViewport(page) } }
        }
    }

    @Deprecated("startActivityForResult is the framework-only path; ActivityResult APIs need AndroidX.")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != REQUEST_FILE) return
        val callback = pendingFileCallback ?: return
        pendingFileCallback = null
        if (resultCode != RESULT_OK || data == null) {
            callback.onReceiveValue(null)
            return
        }
        val rawUris = mutableListOf<Uri>()
        data.clipData?.let { clip ->
            for (index in 0 until clip.itemCount) clip.getItemAt(index)?.uri?.let(rawUris::add)
        }
        data.data?.let(rawUris::add)
        val resolver = SafeUriPolicy.androidResolver(packageManager)
        val allowed = mutableListOf<Uri>()
        var rejectedAny = false
        for (uri in rawUris) {
            when (SafeUriPolicy.validateExternalContentUri(uri.toString(), packageName, resolver)) {
                is SafeUriPolicy.UriDecision.Allowed -> allowed += uri
                is SafeUriPolicy.UriDecision.Rejected -> rejectedAny = true
            }
        }
        if (rejectedAny) toast(R.string.toast_blocked_uri)
        callback.onReceiveValue(allowed.takeIf { it.isNotEmpty() }?.toTypedArray())
    }

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray,
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode != REQUEST_MEDIA) return
        val request = pendingMediaRequest ?: return
        pendingMediaRequest = null
        if (grantResults.isNotEmpty() && grantResults.all { it == PackageManager.PERMISSION_GRANTED }) {
            request.grant(request.resources)
        } else {
            request.deny()
            toast(R.string.toast_media_denied)
        }
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        val dark = isNightMode(newConfig)
        val nightChanged = dark != isDarkTheme
        if (nightChanged) {
            // Re-resolve Theme.DshInstant from values / values-night so
            // `android:isLightTheme` reflects the new system dark mode before
            // Chromium WebView evaluates `prefers-color-scheme`.
            val refreshed = resources.newTheme()
            refreshed.applyStyle(R.style.Theme_DshInstant, true)
            theme.setTo(refreshed)
        }
        super.onConfigurationChanged(newConfig)
        if (nightChanged) {
            applySystemTheme(dark)
            web?.let { view ->
                configureWebViewDarkMode(view)
                view.dispatchConfigurationChanged(newConfig)
            }
        }
        bar.requestApplyInsets()
    }

    private fun isNightMode(config: Configuration): Boolean =
        (config.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES

    private fun surfaceColor(dark: Boolean): Int =
        Color.parseColor(if (dark) "#111317" else "#FFFFFF")

    private fun applySystemTheme(dark: Boolean) {
        isDarkTheme = dark
        val defaultBg = surfaceColor(dark)
        val bg = chromeTopColorOverride ?: defaultBg
        if (::rootContainer.isInitialized) rootContainer.setBackgroundColor(bg)
        startupSplash?.setBackgroundColor(defaultBg)
        web?.setBackgroundColor(bg)
        if (::bar.isInitialized) bar.applyNightMode(dark)
        val barsDark = chromeDarkIconsOverride?.let { !it } ?: dark
        applySystemBarsAppearance(barsDark)
    }

    @Suppress("DEPRECATION")
    private fun applySystemBarsAppearance(dark: Boolean) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val mask = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS or
                WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS
            val appearance = if (dark) 0 else mask
            window.insetsController?.setSystemBarsAppearance(appearance, mask)
        } else {
            var flags = View.SYSTEM_UI_FLAG_LAYOUT_STABLE or
                View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN or
                View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
            if (!dark) {
                flags = flags or View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR or
                    View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR
            }
            window.decorView.systemUiVisibility = flags
        }
    }

    @Suppress("DEPRECATION")
    private fun configureWebViewDarkMode(view: WebView) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            // API 33+: WebView natively mirrors `android:isLightTheme` into
            // `@media (prefers-color-scheme: dark)` without algorithmic inversion.
            view.settings.isAlgorithmicDarkeningAllowed = false
        } else {
            // API 29-32: FORCE_DARK_AUTO tracks the Activity theme's `isLightTheme`.
            view.settings.forceDark = WebSettings.FORCE_DARK_AUTO
        }
    }

    // ── In-app GitHub Release update check (Task 11 §2.2) ──────────────────────────

    private fun runUpdateCheck(
        feedUrl: String,
        allowLoopbackHttp: Boolean,
        silentIfCurrentOrError: Boolean,
    ) {
        if (!silentIfCurrentOrError) {
            toast(R.string.update_checking)
        }
        Thread({
            val result = updateManager.checkForUpdate(feedUrl, allowLoopbackHttp)
            runOnUiThread {
                if (isFinishing || isDestroyed) return@runOnUiThread
                when (result) {
                    is UpdateCheckResult.UpdateAvailable ->
                        showUpdateAvailableDialog(result.release, allowLoopbackHttp)
                    is UpdateCheckResult.UpToDate -> if (!silentIfCurrentOrError) {
                        showUpdateStatusDialog(
                            getString(R.string.update_up_to_date, result.currentVersion, result.currentVersionCode),
                        )
                    }
                    is UpdateCheckResult.IncompatibleApi -> if (!silentIfCurrentOrError) {
                        showUpdateStatusDialog(
                            getString(
                                R.string.update_incompatible_api,
                                result.release.version,
                                result.release.minAndroidApi,
                                result.currentApi,
                            ),
                        )
                    }
                    is UpdateCheckResult.Error -> if (!silentIfCurrentOrError) {
                        showUpdateStatusDialog(getString(R.string.update_error, result.message))
                    }
                }
            }
        }, "dsh-update-check").start()
    }

    private fun showUpdateStatusDialog(message: String) {
        updateDialog?.dismiss()
        val toggleLabel = if (updateManager.autoCheckEnabled) {
            R.string.update_auto_check_on
        } else {
            R.string.update_auto_check_off
        }
        val dialog = AlertDialog.Builder(this)
            .setTitle(R.string.update_dialog_title)
            .setMessage(message)
            .setPositiveButton(android.R.string.ok, null)
            .setNeutralButton(toggleLabel) { _, _ ->
                updateManager.autoCheckEnabled = !updateManager.autoCheckEnabled
                toast(
                    if (updateManager.autoCheckEnabled) R.string.update_auto_check_off
                    else R.string.update_auto_check_on,
                )
            }
            .setNegativeButton(R.string.update_action_test_feed) { _, _ ->
                showCustomUpdateFeedDialog()
            }
            .create()
        updateDialog = dialog
        dialog.show()
    }

    private fun showUpdateAvailableDialog(release: ReleaseMetadata, allowLoopbackHttp: Boolean) {
        updateDialog?.dismiss()
        val summary = getString(
            R.string.update_available_summary,
            release.version,
            release.versionCode,
            release.sha256.take(16),
            release.releaseNotes.ifBlank { "—" },
        )
        val dialog = AlertDialog.Builder(this)
            .setTitle(R.string.update_dialog_title)
            .setMessage(summary)
            .setPositiveButton(R.string.update_action_download) { _, _ ->
                startUpdateDownloadAndVerify(release, allowLoopbackHttp)
            }
            .setNegativeButton(R.string.action_cancel, null)
            .create()
        updateDialog = dialog
        dialog.show()
    }

    private fun showCustomUpdateFeedDialog() {
        val input = EditText(this).apply {
            hint = getString(R.string.update_test_feed_hint)
            inputType = android.text.InputType.TYPE_CLASS_TEXT or android.text.InputType.TYPE_TEXT_VARIATION_URI
            setSingleLine()
        }
        val container = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), dp(8), dp(20), 0)
            addView(input)
        }
        val dialog = AlertDialog.Builder(this)
            .setTitle(R.string.update_test_feed_title)
            .setView(container)
            .setPositiveButton(R.string.update_test_feed_confirm) { _, _ ->
                val raw = input.text.toString().trim()
                if (raw.isNotEmpty()) {
                    val isLoopback = raw.startsWith("http://127.0.0.1") || raw.startsWith("http://localhost")
                    runUpdateCheck(
                        feedUrl = raw,
                        allowLoopbackHttp = isLoopback,
                        silentIfCurrentOrError = false,
                    )
                }
            }
            .setNegativeButton(R.string.action_cancel, null)
            .create()
        updateDialog = dialog
        dialog.show()
    }

    private fun startUpdateDownloadAndVerify(release: ReleaseMetadata, allowLoopbackHttp: Boolean) {
        val progressBar = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
            max = 100
            isIndeterminate = true
        }
        val statusText = TextView(this).apply {
            text = getString(R.string.update_downloading)
            setPadding(0, dp(8), 0, 0)
        }
        val container = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), dp(12), dp(20), dp(12))
            addView(progressBar)
            addView(statusText)
        }
        updateDialog?.dismiss()
        val progressDialog = AlertDialog.Builder(this)
            .setTitle(R.string.update_dialog_title)
            .setView(container)
            .setCancelable(false)
            .create()
        updateDialog = progressDialog
        progressDialog.show()

        Thread({
            try {
                val verifiedApk = updateManager.downloadAndVerify(release, allowLoopbackHttp) { done, total ->
                    runOnUiThread {
                        if (total > 0L) {
                            val pct = ((done * 100L) / total).toInt().coerceIn(0, 100)
                            progressBar.isIndeterminate = false
                            progressBar.progress = pct
                            statusText.text = getString(R.string.update_download_progress, pct)
                        }
                    }
                }
                runOnUiThread {
                    progressDialog.dismiss()
                    if (isFinishing || isDestroyed) return@runOnUiThread
                    if (!UpdateInstaller.canRequestPackageInstalls(this)) {
                        pendingVerifiedUpdateApk = verifiedApk
                        AlertDialog.Builder(this)
                            .setTitle(R.string.update_permission_title)
                            .setMessage(R.string.update_permission_message)
                            .setPositiveButton(R.string.update_permission_open) { _, _ ->
                                UpdateInstaller.openInstallPermissionSettings(this)
                            }
                            .setNegativeButton(R.string.action_cancel) { _, _ ->
                                pendingVerifiedUpdateApk = null
                            }
                            .show()
                    } else {
                        UpdateInstaller.launchSystemInstaller(this, verifiedApk)
                    }
                }
            } catch (exc: UpdateVerificationException) {
                val msg = when (exc.reason) {
                    VerificationFailureReason.SHA256_MISMATCH -> getString(R.string.update_verify_failed_sha)
                    VerificationFailureReason.SIGNATURE_MISMATCH -> getString(R.string.update_verify_failed_sig)
                    else -> getString(R.string.update_verify_failed_generic, exc.message ?: exc.reason.name)
                }
                runOnUiThread {
                    progressDialog.dismiss()
                    if (!isFinishing && !isDestroyed) {
                        AlertDialog.Builder(this)
                            .setTitle(R.string.update_dialog_title)
                            .setMessage(msg)
                            .setPositiveButton(android.R.string.ok, null)
                            .show()
                    }
                }
            } catch (exc: Exception) {
                runOnUiThread {
                    progressDialog.dismiss()
                    if (!isFinishing && !isDestroyed) {
                        AlertDialog.Builder(this)
                            .setTitle(R.string.update_dialog_title)
                            .setMessage(getString(R.string.update_verify_failed_generic, exc.message ?: "unknown error"))
                            .setPositiveButton(android.R.string.ok, null)
                            .show()
                    }
                }
            }
        }, "dsh-update-download").start()
    }

    // ── Small helpers ───────────────────────────────────────────────────────────────

    private fun preferencesSelection(): HostController.Selection {
        val prefs = getSharedPreferences(PREFS, MODE_PRIVATE)
        return object : HostController.Selection {
            override fun get(): String? = prefs.getString(KEY_SELECTED_HOST, null)
            override fun put(id: String?) {
                prefs.edit().apply {
                    if (id == null) remove(KEY_SELECTED_HOST) else putString(KEY_SELECTED_HOST, id)
                }.apply()
            }
        }
    }

    private fun toast(textRes: Int) = Toast.makeText(this, textRes, Toast.LENGTH_SHORT).show()

    private fun toast(text: String) = Toast.makeText(this, text, Toast.LENGTH_SHORT).show()

    /** Name the host bar shows: the loading page and the local runtime both borrow the local-engine label. */
    private fun hostBarName(): String? =
        if (bootPageVisible || currentOrigin?.startsWith(LOOPBACK_PREFIX) == true) {
            getString(R.string.host_list_local)
        } else {
            hosts.selected()?.name
        }

    private fun profileMode(): String {
        val prefs = getSharedPreferences(PREFS, MODE_PRIVATE)
        return AndroidProfile.normalizeProfileName(prefs.getString(KEY_PROFILE_MODE, AndroidProfile.PROFILE_NAME))
    }

    private fun saveProfileMode(mode: String) {
        val prefs = getSharedPreferences(PREFS, MODE_PRIVATE)
        prefs.edit().putString(KEY_PROFILE_MODE, AndroidProfile.normalizeProfileName(mode)).apply()
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density + 0.5f).toInt()

    private companion object {
        const val REQUEST_FILE = 41
        const val REQUEST_MEDIA = 42
        const val REQUEST_NOTIFICATIONS = 43
        const val RENDERER_RESTART_DELAY_MS = 200L
        const val LOOPBACK_PREFIX = "http://127.0.0.1:"
        const val PREFS = "shell"
        const val KEY_SELECTED_HOST = "selectedHostId"
        const val KEY_PROFILE_MODE = "profileMode"
        const val EXTRA_HOST_ID = "dev.dshinstant.app.extra.HOST_ID"
        const val STATE_ORIGIN = "origin"
    }
}
