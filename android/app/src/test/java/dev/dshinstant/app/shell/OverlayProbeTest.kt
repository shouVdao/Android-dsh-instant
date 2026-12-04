package dev.dshinstant.app.shell

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class OverlayProbeTest {
    /** evaluateJavascript hands back the probe result as a JSON-encoded string. */
    private fun envelope(json: String): String = JSONObject.quote(json)

    @Test
    fun everythingClosed() {
        val state = OverlayProbe.parse(envelope("""{"drawer":false,"modal":false,"overlay":false}"""))
        assertFalse(state.drawerOpen)
        assertFalse(state.modalOpen)
        assertFalse(state.overlayOpen)
    }

    @Test
    fun drawerOnly() {
        val state = OverlayProbe.parse(envelope("""{"drawer":true,"modal":false,"overlay":true}"""))
        assertTrue(state.drawerOpen)
        assertFalse(state.modalOpen)
        assertTrue(state.overlayOpen)
    }

    @Test
    fun modalOnly() {
        val state = OverlayProbe.parse(envelope("""{"drawer":false,"modal":true,"overlay":true}"""))
        assertTrue(state.modalOpen)
        assertTrue(state.overlayOpen)
    }

    @Test
    fun unquotedObjectIsAlsoAccepted() {
        val state = OverlayProbe.parse("""{"drawer":true,"modal":true,"overlay":true}""")
        assertTrue(state.drawerOpen)
        assertTrue(state.modalOpen)
    }

    @Test
    fun malformedOrMissingResultsMeanClosed() {
        assertFalse(OverlayProbe.parse(null).overlayOpen)
        assertFalse(OverlayProbe.parse("").overlayOpen)
        assertFalse(OverlayProbe.parse("null").overlayOpen)
        assertFalse(OverlayProbe.parse(envelope("not json at all")).overlayOpen)
        assertFalse(OverlayProbe.parse("\"true\"").overlayOpen)
    }

    @Test
    fun theProbeAndTheDrawerClosingScriptTargetUpstreamMarkers() {
        assertTrue(OverlayProbe.PROBE.contains("data-shortcut-modal"))
        assertTrue(OverlayProbe.PROBE.contains("[role=\"dialog\"]"))
        assertTrue(OverlayProbe.PROBE.contains("data-menu-popup"))
        assertTrue(OverlayProbe.CLOSE_DRAWER.contains("data-sidebar-toggle"))
        // The probe must stay read-only: it may not touch the remote page state.
        assertFalse(OverlayProbe.PROBE.contains("click()"))
        assertFalse(OverlayProbe.PROBE.contains("dispatchEvent"))
    }
}
