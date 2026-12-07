package dev.dshinstant.app.shell

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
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

    @Test
    fun parseChromeConfigAcceptsValidPluginPayload() {
        val config = AndroidUiBridge.parseChromeConfig(
            """
            {
              "immersiveSystemBars": true,
              "transparentStatusBar": true,
              "transparentNavigationBar": true,
              "hideHostBar": true,
              "darkIcons": true,
              "topColor": "#EBF1FE"
            }
            """.trimIndent(),
        )
        assertNotNull(config)
        assertEquals(true, config!!.immersiveSystemBars)
        assertEquals(true, config.transparentStatusBar)
        assertEquals(true, config.transparentNavigationBar)
        assertEquals(true, config.hideHostBar)
        assertEquals(true, config.darkIcons)
        assertEquals(0xFFEBF1FE.toInt(), config.topColorArgb)
    }

    @Test
    fun parseChromeConfigDefaultsTransparentBarsToImmersiveFlagAndIgnoresInvalidOptionalFields() {
        val config = AndroidUiBridge.parseChromeConfig(
            """{"immersiveSystemBars": true, "darkIcons": "yes", "topColor": "not-a-color"}""",
        )
        assertNotNull(config)
        assertTrue(config!!.immersiveSystemBars)
        assertTrue(config.transparentStatusBar)
        assertTrue(config.transparentNavigationBar)
        assertFalse(config.hideHostBar)
        assertNull(config.darkIcons)
        assertNull(config.topColorArgb)
    }

    @Test
    fun parseChromeConfigFailsClosedOnMalformedOrOversizedJson() {
        assertNull(AndroidUiBridge.parseChromeConfig(null))
        assertNull(AndroidUiBridge.parseChromeConfig(""))
        assertNull(AndroidUiBridge.parseChromeConfig("   "))
        assertNull(AndroidUiBridge.parseChromeConfig("{not json"))
        assertNull(AndroidUiBridge.parseChromeConfig("[1,2,3]"))
        assertNull(AndroidUiBridge.parseChromeConfig("{" + "a".repeat(5000) + "}"))
    }

    @Test
    fun parseHexColorArgbAcceptsSixAndEightDigitHexOnly() {
        assertEquals(0xFF0E131D.toInt(), AndroidUiBridge.parseHexColorArgb("#0E131D"))
        assertEquals(0x80EBF1FE.toInt(), AndroidUiBridge.parseHexColorArgb("#80EBF1FE"))
        assertNull(AndroidUiBridge.parseHexColorArgb(null))
        assertNull(AndroidUiBridge.parseHexColorArgb("#FFF"))
        assertNull(AndroidUiBridge.parseHexColorArgb("EBF1FE"))
        assertNull(AndroidUiBridge.parseHexColorArgb("#GGGGGG"))
    }

    @Test
    fun chromeShimScriptWrapsNativeBridgeIdempotently() {
        assertTrue(AndroidUiBridge.CHROME_SHIM_SCRIPT.contains(AndroidUiBridge.CHROME_BRIDGE))
        assertTrue(AndroidUiBridge.CHROME_SHIM_SCRIPT.contains(AndroidUiBridge.CHROME_NATIVE_INTERFACE))
        assertTrue(AndroidUiBridge.CHROME_SHIM_SCRIPT.contains("__dshNative"))
        assertTrue(AndroidUiBridge.CHROME_SHIM_SCRIPT.contains("JSON.stringify"))
        assertFalse(AndroidUiBridge.CHROME_SHIM_SCRIPT.contains("eval("))
    }

    @Test
    fun isTrustedChromeUrlEnforcesOriginIsolation() {
        assertTrue(
            AndroidUiBridge.isTrustedChromeUrl(
                url = "http://127.0.0.1:41234/session/1",
                currentOrigin = "http://127.0.0.1:41234/",
                localOrigin = "http://127.0.0.1:41234",
                activeTunnelOrigin = null,
                bootPageVisible = false,
            ),
        )
        assertTrue(
            AndroidUiBridge.isTrustedChromeUrl(
                url = "http://127.0.1.2:48001/",
                currentOrigin = "http://127.0.1.2:48001/",
                localOrigin = "http://127.0.0.1:41234",
                activeTunnelOrigin = "http://127.0.1.2:48001",
                bootPageVisible = false,
            ),
        )
        assertTrue(
            AndroidUiBridge.isTrustedChromeUrl(
                url = "https://dsh.example.com/chat",
                currentOrigin = "https://dsh.example.com",
                localOrigin = "http://127.0.0.1:41234",
                activeTunnelOrigin = null,
                bootPageVisible = false,
            ),
        )
        // Boot page, blank/data URLs, missing origin, and foreign origins are always rejected.
        assertFalse(
            AndroidUiBridge.isTrustedChromeUrl(
                url = "http://127.0.0.1:41234/",
                currentOrigin = "http://127.0.0.1:41234/",
                localOrigin = "http://127.0.0.1:41234",
                activeTunnelOrigin = null,
                bootPageVisible = true,
            ),
        )
        assertFalse(
            AndroidUiBridge.isTrustedChromeUrl(
                url = "about:blank",
                currentOrigin = "http://127.0.0.1:41234/",
                localOrigin = "http://127.0.0.1:41234",
                activeTunnelOrigin = null,
                bootPageVisible = false,
            ),
        )
        assertFalse(
            AndroidUiBridge.isTrustedChromeUrl(
                url = "https://evil.example.com/",
                currentOrigin = "https://dsh.example.com",
                localOrigin = "http://127.0.0.1:41234",
                activeTunnelOrigin = null,
                bootPageVisible = false,
            ),
        )
        assertFalse(
            AndroidUiBridge.isTrustedChromeUrl(
                url = "http://127.0.0.1:41234/",
                currentOrigin = null,
                localOrigin = "http://127.0.0.1:41234",
                activeTunnelOrigin = null,
                bootPageVisible = false,
            ),
        )
    }
}
