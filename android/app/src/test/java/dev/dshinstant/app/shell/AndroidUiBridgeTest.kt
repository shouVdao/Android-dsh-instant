package dev.dshinstant.app.shell

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class AndroidUiBridgeTest {
    private fun envelope(result: String): String = JSONObject.quote(result)

    @Test
    fun consumedOnlyForAnExplicitConsumption() {
        assertTrue(AndroidUiBridge.consumed(envelope("consumed")))
        assertFalse(AndroidUiBridge.consumed(envelope("pass")))
        assertFalse(AndroidUiBridge.consumed(envelope("absent")))
    }

    @Test
    fun missingOrMalformedResultsFallThrough() {
        assertFalse(AndroidUiBridge.consumed(null))
        assertFalse(AndroidUiBridge.consumed(""))
        assertFalse(AndroidUiBridge.consumed("null"))
        assertFalse(AndroidUiBridge.consumed("\"pass\""))
        assertFalse(AndroidUiBridge.consumed("\"cons"))
        assertFalse(AndroidUiBridge.consumed("consumed"))
        assertFalse(AndroidUiBridge.consumed(envelope("true")))
    }

    @Test
    fun backProbeTargetsThePluginHandlerAndNeverThrowsIntoThePage() {
        assertTrue(AndroidUiBridge.BACK_PROBE.contains(AndroidUiBridge.BACK_HANDLER))
        assertTrue(AndroidUiBridge.BACK_PROBE.contains("typeof handler !== 'function'"))
        assertTrue(AndroidUiBridge.BACK_PROBE.contains("catch (error)"))
        // The probe must stay a query: it may not install or remove anything.
        assertFalse(AndroidUiBridge.BACK_PROBE.contains("addEventListener"))
        assertFalse(AndroidUiBridge.BACK_PROBE.contains("dispatchEvent"))
    }

    @Test
    fun viewportScriptPushesTheShellGeometryThroughThePluginSink() {
        val script = AndroidUiBridge.viewportScript(
            insetTop = 24,
            insetRight = 0,
            insetBottom = 48,
            insetLeft = 0,
            imeHeight = 300,
            viewportHeight = 800,
        )
        assertTrue(script.contains(AndroidUiBridge.VIEWPORT_SINK))
        assertTrue(script.contains("top: 24"))
        assertTrue(script.contains("bottom: 48"))
        assertTrue(script.contains("height: 300"))
        assertTrue(script.contains("height: 800"))
        assertFalse(script.contains("eval("))
    }

    @Test
    fun viewportScriptClampsNegativeMeasurements() {
        val script = AndroidUiBridge.viewportScript(
            insetTop = -12,
            insetRight = -1,
            insetBottom = -2,
            insetLeft = -3,
            imeHeight = -4,
            viewportHeight = -5,
        )
        assertTrue(script.contains("top: 0"))
        assertTrue(script.contains("right: 0"))
        assertTrue(script.contains("bottom: 0"))
        assertTrue(script.contains("left: 0"))
        assertTrue(script.contains("height: 0"))
        assertFalse(script.contains("-1"))
    }
}
