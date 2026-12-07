package dev.dshinstant.app.shell

import org.json.JSONException
import org.json.JSONObject

/**
 * The contract between this shell and Android UI Client plugins running inside
 * the product page (such as `@dsh-instant/dsh-android-ui` and optional custom
 * frontend themes like `@dsh-instant/dsh-go-frontend`).
 *
 * The plugin is the Android-specific UI layer: it owns the back-stack priority
 * order (popups → right panel → drawer → global panel → conversation), maps the
 * shell's geometry onto page CSS variables, and may optionally request
 * immersive edge-to-edge chrome (hiding the native host bar and extending the
 * WebView behind transparent system bars). This bridge only carries those UI
 * calls; it grants the page no OS or runtime capability.
 *
 * All globals are additive: a page without a plugin simply answers `absent`
 * and keeps the shell's original host bar and inset padding.
 */
object AndroidUiBridge {
    /** Installed by the plugin; returns `true` when it consumed the press. */
    const val BACK_HANDLER = "__DSH_ANDROID_BACK__"

    /** Installed by the plugin; receives the shell-reported viewport geometry. */
    const val VIEWPORT_SINK = "__DSH_ANDROID_VIEWPORT__"

    /** Exposed by the shell on trusted product origins for optional immersive chrome control. */
    const val CHROME_BRIDGE = "__DSH_ANDROID_CHROME__"

    /** Native `@JavascriptInterface` backing [CHROME_BRIDGE]. */
    const val CHROME_NATIVE_INTERFACE = "__DSH_ANDROID_CHROME_NATIVE__"

    private const val MAX_CHROME_JSON_LENGTH = 4096
    private const val CONSUMED = "consumed"
    private const val PASS = "pass"
    private const val ABSENT = "absent"

    /**
     * Parsed, validated chrome request sent by a trusted frontend plugin through
     * `window.__DSH_ANDROID_CHROME__.configure(options)`.
     */
    data class ChromeConfig(
        val immersiveSystemBars: Boolean = false,
        val transparentStatusBar: Boolean = false,
        val transparentNavigationBar: Boolean = false,
        val hideHostBar: Boolean = false,
        val darkIcons: Boolean? = null,
        val topColorArgb: Int? = null,
    )

    /**
     * Idempotent JS shim wrapping [CHROME_NATIVE_INTERFACE] as
     * `window.__DSH_ANDROID_CHROME__ = { configure(options), reset() }`.
     * Installed only on trusted product origins.
     */
    val CHROME_SHIM_SCRIPT: String = """
        (function () {
          if (typeof window === 'undefined') return false;
          var nativeBridge = window.$CHROME_NATIVE_INTERFACE;
          if (!nativeBridge) return false;
          if (window.$CHROME_BRIDGE && window.$CHROME_BRIDGE.__dshNative === true) return true;
          window.$CHROME_BRIDGE = {
            __dshNative: true,
            configure: function (options) {
              try {
                if (typeof nativeBridge.configure === 'function') {
                  var payload = options && typeof options === 'object' ? options : {};
                  nativeBridge.configure(JSON.stringify(payload));
                  return true;
                }
              } catch (_error) {}
              return false;
            },
            reset: function () {
              try {
                if (typeof nativeBridge.reset === 'function') {
                  nativeBridge.reset();
                  return true;
                }
              } catch (_error) {}
              return false;
            }
          };
          return true;
        })()
    """.trimIndent()

    /**
     * Parses a JSON object passed from JS into a [ChromeConfig]. Fails closed
     * (returns `null`) on empty, oversized, or malformed payloads.
     */
    fun parseChromeConfig(rawJson: String?): ChromeConfig? {
        val trimmed = rawJson?.trim().orEmpty()
        if (trimmed.isEmpty() || trimmed.length > MAX_CHROME_JSON_LENGTH) return null
        val obj = try {
            JSONObject(trimmed)
        } catch (_: JSONException) {
            return null
        }
        val immersive = (obj.opt("immersiveSystemBars") as? Boolean) ?: false
        val transparentStatus = (obj.opt("transparentStatusBar") as? Boolean) ?: immersive
        val transparentNav = (obj.opt("transparentNavigationBar") as? Boolean) ?: immersive
        val hideHostBar = (obj.opt("hideHostBar") as? Boolean) ?: false
        val darkIcons = obj.opt("darkIcons") as? Boolean
        val topColorArgb = parseHexColorArgb(obj.opt("topColor") as? String)
        return ChromeConfig(
            immersiveSystemBars = immersive,
            transparentStatusBar = transparentStatus,
            transparentNavigationBar = transparentNav,
            hideHostBar = hideHostBar,
            darkIcons = darkIcons,
            topColorArgb = topColorArgb,
        )
    }

    /**
     * Parses `#RRGGBB` or `#AARRGGBB` into an Android ARGB int without touching
     * Android framework classes so unit tests run on plain JVM.
     */
    fun parseHexColorArgb(raw: String?): Int? {
        val trimmed = raw?.trim().orEmpty()
        if (!trimmed.startsWith("#")) return null
        val hex = trimmed.substring(1)
        if (hex.length != 6 && hex.length != 8) return null
        for (ch in hex) {
            val valid = ch in '0'..'9' || ch in 'a'..'f' || ch in 'A'..'F'
            if (!valid) return null
        }
        val parsed = hex.toLongOrNull(16) ?: return null
        return if (hex.length == 6) {
            (0xFF000000L or parsed).toInt()
        } else {
            parsed.toInt()
        }
    }

    /**
     * Returns `true` only when the WebView is currently showing a trusted
     * product origin matching the shell's active origin isolation policy —
     * never on the boot loading page, `about:blank`, `data:`, or foreign hosts.
     */
    fun isTrustedChromeUrl(
        url: String?,
        currentOrigin: String?,
        localOrigin: String?,
        activeTunnelOrigin: String?,
        bootPageVisible: Boolean,
    ): Boolean {
        if (bootPageVisible) return false
        if (currentOrigin.isNullOrBlank()) return false
        if (!BackRouter.isProductUrl(url)) return false
        return ExternalLinkPolicy.decide(
            url = url!!,
            currentOrigin = currentOrigin,
            localOrigin = localOrigin,
            activeTunnelOrigin = activeTunnelOrigin,
        ) is ExternalLinkPolicy.Decision.InWebView
    }

    /**
     * Asks the page whether it wants the press. The handler runs on the page's
     * own stack, inside the plugin's effect, so a disable restores the original
     * behavior by the time this probe runs.
     */
    val BACK_PROBE: String = """
        (function () {
          var handler = typeof window !== 'undefined' ? window.$BACK_HANDLER : null;
          if (typeof handler !== 'function') return '$ABSENT';
          try {
            return handler() === true ? '$CONSUMED' : '$PASS';
          } catch (error) {
            return '$ABSENT';
          }
        })()
    """.trimIndent()

    /**
     * Interprets the JSON-encoded result of [BACK_PROBE]. Only an explicit
     * `"consumed"` answer stops the shell; anything else — including a missing
     * plugin, a page error or a malformed envelope — falls through to the
     * existing router.
     */
    fun consumed(rawResult: String?): Boolean {
        val trimmed = rawResult?.trim().orEmpty()
        if (trimmed.length < 2 || !trimmed.startsWith("\"") || !trimmed.endsWith("\"")) return false
        return trimmed.substring(1, trimmed.length - 1) == CONSUMED
    }

    /**
     * Pushes the current geometry to the page. Every value is in CSS pixels:
     * Android reports physical pixels, and the caller divides by the display
     * density first (a WebView maps 1 CSS px to 1 dp). The numbers are computed
     * from the Android insets, never page input, so the script cannot be steered
     * from the remote content.
     */
    fun viewportScript(
        insetTop: Int,
        insetRight: Int,
        insetBottom: Int,
        insetLeft: Int,
        imeHeight: Int,
        viewportHeight: Int,
    ): String = """
        (function () {
          var sink = typeof window !== 'undefined' ? window.$VIEWPORT_SINK : null;
          if (typeof sink !== 'function') return false;
          sink({
            insets: { top: ${insetTop.coerceAtLeast(0)}, right: ${insetRight.coerceAtLeast(0)}, bottom: ${insetBottom.coerceAtLeast(0)}, left: ${insetLeft.coerceAtLeast(0)} },
            ime: { height: ${imeHeight.coerceAtLeast(0)} },
            viewport: { height: ${viewportHeight.coerceAtLeast(0)} }
          });
          return true;
        })()
    """.trimIndent()
}
