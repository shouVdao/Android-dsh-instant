package dev.dshinstant.app.shell

/**
 * Pure back-gesture routing: the WebView state is read first (asynchronously), then the
 * decision is made here so the ordering is unit-testable without an Activity.
 */
class BackRouter(
    private val confirmWindowMs: Long = 2_000,
    private val clock: () -> Long = System::currentTimeMillis,
) {
    sealed interface Step {
        /** A dialog, menu or lightbox is open: a native Escape closes it in the product. */
        data object Escape : Step

        /** The left drawer is open: click the product's own toggle. */
        data object CloseDrawer : Step

        /** Ordinary in-page history back. */
        data object WebBack : Step

        /** Root reached: nothing to close yet, so ask for a second press. */
        data object ConfirmAgain : Step

        /** Second press inside the window: leave (host list, or the app). */
        data object Leave : Step
    }

    private var armedAt: Long? = null

    /** Resets the "press again" timer; called on any navigation the shell performs itself. */
    fun reset() {
        armedAt = null
    }

    fun press(overlay: OverlayProbe.State, canGoBack: Boolean): Step {
        if (overlay.modalOpen) {
            armedAt = null
            return Step.Escape
        }
        if (overlay.drawerOpen) {
            armedAt = null
            return Step.CloseDrawer
        }
        if (canGoBack) {
            armedAt = null
            return Step.WebBack
        }
        val now = clock()
        val previous = armedAt
        armedAt = now
        return if (previous != null && now - previous <= confirmWindowMs) {
            armedAt = null
            Step.Leave
        } else {
            Step.ConfirmAgain
        }
    }

    /** Whether leaving should open the host list rather than finish the activity. */
    fun leavesToHostList(hostCount: Int): Boolean = hostCount > 1
}
