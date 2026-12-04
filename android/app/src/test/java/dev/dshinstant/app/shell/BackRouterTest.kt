package dev.dshinstant.app.shell

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class BackRouterTest {
    private var now = 10_000L
    private val router = BackRouter(confirmWindowMs = 2_000L, clock = { now })

    private fun press(drawer: Boolean = false, modal: Boolean = false, canGoBack: Boolean = false): BackRouter.Step =
        router.press(OverlayProbe.State(drawerOpen = drawer, modalOpen = modal), canGoBack)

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
}
