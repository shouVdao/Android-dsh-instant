package dev.dshinstant.app.shell

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class BackRouterTest {
    private var now = 10_000L
    private val router = BackRouter(confirmWindowMs = 2_000L, clock = { now })

    private fun press(
        drawer: Boolean = false,
        modal: Boolean = false,
        canGoBack: Boolean = false,
        currentUrl: String? = LOCAL_URL,
        previousUrl: String? = if (canGoBack) LOCAL_PREV_URL else null,
        hasRecoverableOrigin: Boolean = false,
    ): BackRouter.Step = router.press(
        overlay = OverlayProbe.State(drawerOpen = drawer, modalOpen = modal),
        canGoBack = canGoBack,
        currentUrl = currentUrl,
        previousUrl = previousUrl,
        hasRecoverableOrigin = hasRecoverableOrigin,
    )

    @Test
    fun modalLayerClosesFirstWithEscape() {
        assertEquals(BackRouter.Step.Escape, press(drawer = true, modal = true))
    }

    @Test
    fun drawerClosesBeforeHistory() {
        assertEquals(BackRouter.Step.CloseDrawer, press(drawer = true, canGoBack = true))
    }

    @Test
    fun historyBackComesBeforeLeaving() {
        assertEquals(BackRouter.Step.WebBack, press(canGoBack = true))
    }

    @Test
    fun historyBackWorksOnRemoteHttpsOrigin() {
        assertEquals(
            BackRouter.Step.WebBack,
            press(
                canGoBack = true,
                currentUrl = "https://dsh.example.com/plugins/demo",
                previousUrl = "https://dsh.example.com/plugins",
            ),
        )
    }

    @Test
    fun historyBackNeverStepsBackIntoBootPageAboutBlank() {
        assertEquals(
            BackRouter.Step.ConfirmAgain,
            press(
                canGoBack = true,
                currentUrl = LOCAL_URL,
                previousUrl = "about:blank",
            ),
        )
    }

    @Test
    fun historyBackNeverStepsBackIntoBootPageDataDocumentOrNullUrl() {
        assertEquals(
            BackRouter.Step.ConfirmAgain,
            press(
                canGoBack = true,
                currentUrl = LOCAL_URL,
                previousUrl = "data:text/html;charset=utf-8,<html></html>",
            ),
        )
        router.reset()
        assertEquals(
            BackRouter.Step.ConfirmAgain,
            press(
                canGoBack = true,
                currentUrl = LOCAL_URL,
                previousUrl = null,
            ),
        )
    }

    @Test
    fun staleBootPageRecoversToActiveOriginInsteadOfWebBack() {
        assertEquals(
            BackRouter.Step.RecoverOrigin,
            press(
                canGoBack = true,
                currentUrl = "about:blank",
                previousUrl = LOCAL_URL,
                hasRecoverableOrigin = true,
            ),
        )
        assertEquals(
            BackRouter.Step.RecoverOrigin,
            press(
                canGoBack = false,
                currentUrl = "data:text/html,boot",
                hasRecoverableOrigin = true,
            ),
        )
        assertEquals(
            BackRouter.Step.RecoverOrigin,
            press(
                canGoBack = false,
                currentUrl = null,
                hasRecoverableOrigin = true,
            ),
        )
    }

    @Test
    fun staleBootPageWithoutRecoverableOriginConfirmsThenLeaves() {
        assertEquals(
            BackRouter.Step.ConfirmAgain,
            press(
                canGoBack = true,
                currentUrl = "about:blank",
                previousUrl = LOCAL_URL,
                hasRecoverableOrigin = false,
            ),
        )
        now += 500
        assertEquals(
            BackRouter.Step.Leave,
            press(
                canGoBack = true,
                currentUrl = "about:blank",
                previousUrl = LOCAL_URL,
                hasRecoverableOrigin = false,
            ),
        )
    }

    @Test
    fun productUrlClassificationRejectsNonHttpSchemes() {
        assertTrue(BackRouter.isProductUrl("http://127.0.0.1:41963/"))
        assertTrue(BackRouter.isProductUrl("http://127.0.1.2:3080/chat"))
        assertTrue(BackRouter.isProductUrl("https://dsh.example.com/"))
        assertFalse(BackRouter.isProductUrl(null))
        assertFalse(BackRouter.isProductUrl(""))
        assertFalse(BackRouter.isProductUrl("about:blank"))
        assertFalse(BackRouter.isProductUrl("data:text/html;base64,PGh0bWw+"))
        assertFalse(BackRouter.isProductUrl("file:///android_asset/boot-loading/index.html"))
    }

    @Test
    fun rootNeedsTwoPressesInsideTheWindow() {
        assertEquals(BackRouter.Step.ConfirmAgain, press())
        now += 1_000
        assertEquals(BackRouter.Step.Leave, press())
    }

    @Test
    fun theConfirmationWindowExpires() {
        assertEquals(BackRouter.Step.ConfirmAgain, press())
        now += 2_001
        assertEquals(BackRouter.Step.ConfirmAgain, press())
    }

    @Test
    fun resetInvalidatesAPendingConfirmation() {
        press()
        router.reset()
        now += 500
        assertEquals(BackRouter.Step.ConfirmAgain, press())
    }

    @Test
    fun navigatingDuringTheConfirmationWindowCancelsIt() {
        press()
        now += 300
        press(drawer = true)
        assertEquals(BackRouter.Step.ConfirmAgain, press())
    }

    @Test
    fun leavingTargetDependsOnHowManyHostsExist() {
        assertFalse(router.leavesToHostList(hostCount = 1))
        assertTrue(router.leavesToHostList(hostCount = 2))
    }

    private companion object {
        const val LOCAL_URL = "http://127.0.0.1:41963/plugins/demo"
        const val LOCAL_PREV_URL = "http://127.0.0.1:41963/plugins"
    }
}
