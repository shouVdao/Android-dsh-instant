package dev.dshinstant.app.shell

/**
 * The contract between this shell and the `@dsh-instant/dsh-android-ui` Client
 * plugin, which runs inside the remote page.
 *
 * The plugin is the Android-specific UI layer: it owns the back-stack priority
 * order (popups → right panel → drawer → global panel → conversation) and it
 * maps the shell's geometry onto page CSS variables. This bridge only carries
 * the two calls; it installs nothing and it grants the page no capability.
 *
 * The globals are additive: a page without the plugin simply answers `absent`
 * and the shell keeps its own original-host behavior ([OverlayProbe] + Escape).
 */
object AndroidUiBridge {
    /** Installed by the plugin; returns `true` when it consumed the press. */
    const val BACK_HANDLER = "__DSH_ANDROID_BACK__"

    /** Installed by the plugin; receives the shell-reported viewport geometry. */
    const val VIEWPORT_SINK = "__DSH_ANDROID_VIEWPORT__"

    private const val CONSUMED = "consumed"
    private const val PASS = "pass"
    private const val ABSENT = "absent"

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
