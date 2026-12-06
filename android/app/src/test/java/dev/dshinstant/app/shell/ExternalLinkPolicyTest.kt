package dev.dshinstant.app.shell

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ExternalLinkPolicyTest {
    private val origin = "http://10.33.62.36:3080"

    private fun decide(
        url: String,
        currentOrigin: String? = origin,
        localOrigin: String? = null,
    ): ExternalLinkPolicy.Decision = ExternalLinkPolicy.decide(url, currentOrigin, localOrigin)

    @Test
    fun navigationInsideTheOriginStaysInTheWebView() {
        assertEquals(ExternalLinkPolicy.Decision.InWebView, decide("http://10.33.62.36:3080/session/1"))
        assertEquals(ExternalLinkPolicy.Decision.InWebView, decide("HTTPS://DSH.EXAMPLE.COM/a", "https://dsh.example.com"))
        assertEquals(ExternalLinkPolicy.Decision.InWebView, decide("https://dsh.example.com:443/", "https://dsh.example.com"))
        assertEquals(ExternalLinkPolicy.Decision.InWebView, decide("/relative/path"))
        assertEquals(ExternalLinkPolicy.Decision.InWebView, decide("?query=1"))
        assertEquals(ExternalLinkPolicy.Decision.InWebView, decide("about:blank"))
    }

    @Test
    fun otherHttpOriginsGoToTheSystemBrowser() {
        val decision = decide("https://example.com/docs")
        assertTrue(decision is ExternalLinkPolicy.Decision.Externally)
        assertEquals("https://example.com/docs", (decision as ExternalLinkPolicy.Decision.Externally).url)
        assertTrue(decide("http://10.33.62.36:3081/other") is ExternalLinkPolicy.Decision.Externally)
        // Different scheme on the same host:port is a different origin.
        assertTrue(decide("https://10.33.62.36:3080/") is ExternalLinkPolicy.Decision.Externally)
    }

    @Test
    fun dangerousSchemesAreOnlyBlockedNeverOpened() {
        listOf(
            "javascript:alert(1)",
            "file:///etc/hosts",
            "content://com.android.providers.contacts/contacts",
            "data:text/html,<h1>x</h1>",
            "blob:http://10.33.62.36:3080/123",
            "intent://scan/#Intent;scheme=zxing;end",
        ).forEach { url ->
            val decision = decide(url)
            assertTrue("$url must be blocked, got $decision", decision is ExternalLinkPolicy.Decision.Blocked)
        }
    }

    @Test
    fun loopbackDestinationsAreBlockedInsteadOfHandedToTheBrowser() {
        listOf(
            "http://127.0.0.1:3080/",
            "http://localhost:3080/",
            "http://[::1]:3080/",
        ).forEach { url ->
            val decision = decide(url)
            assertTrue("$url must be blocked, got $decision", decision is ExternalLinkPolicy.Decision.Blocked)
        }
    }

    @Test
    fun aMissingCurrentOriginNeverSendsAnythingToTheSystemBrowser() {
        assertTrue(decide("https://example.com", currentOrigin = null) is ExternalLinkPolicy.Decision.Blocked)
        assertTrue(decide("http://10.33.62.36:3080/", currentOrigin = null) is ExternalLinkPolicy.Decision.Blocked)
        assertEquals(ExternalLinkPolicy.Decision.InWebView, decide("/session/1", currentOrigin = null))
    }

    @Test
    fun theLocalRuntimeOriginIsTheOnlyLoopbackAddressThatStaysInside() {
        val local = "http://127.0.0.1:41991"
        // While the loading page is up, the switch to the local runtime is allowed.
        assertEquals(
            ExternalLinkPolicy.Decision.InWebView,
            decide("$local/?token=abc", currentOrigin = null, localOrigin = local),
        )
        // Once the local page is displayed, its own links stay inside.
        assertEquals(
            ExternalLinkPolicy.Decision.InWebView,
            decide("$local/session/1", currentOrigin = local, localOrigin = local),
        )
        // Every other loopback address is still refused, even with a trusted local origin.
        listOf("http://127.0.0.1:3080/", "http://localhost:41991/", "http://[::1]:41991/", "http://127.0.0.2:41991/")
            .forEach { url ->
                val decision = decide(url, currentOrigin = local, localOrigin = local)
                assertTrue("$url must be blocked, got $decision", decision is ExternalLinkPolicy.Decision.Blocked)
            }
    }

    @Test
    fun aRemoteHostPageCannotReachTheLocalRuntime() {
        val local = "http://127.0.0.1:41991"
        val decision = decide("$local/", currentOrigin = origin, localOrigin = local)
        assertTrue("a remote page must not probe loopback, got $decision", decision is ExternalLinkPolicy.Decision.Blocked)
    }

    @Test
    fun withoutATrustedLocalOriginLoopbackStaysBlocked() {
        val decision = decide("http://127.0.0.1:41991/", currentOrigin = "http://127.0.0.1:41991", localOrigin = null)
        assertTrue("loopback must stay blocked, got $decision", decision is ExternalLinkPolicy.Decision.Blocked)
    }

    @Test
    fun isolatedTunnelLoopbackOriginAllowsOnlyItsOwnOrigin() {
        val local = "http://127.0.0.1:41991"
        val tunnelA = "http://127.0.1.10:42001"
        val tunnelB = "http://127.0.1.11:42002"

        // Same tunnel origin stays inside WebView.
        assertEquals(
            ExternalLinkPolicy.Decision.InWebView,
            ExternalLinkPolicy.decide("$tunnelA/session/1", currentOrigin = tunnelA, localOrigin = local, activeTunnelOrigin = tunnelA),
        )
        // Tunnel A cannot reach Tunnel B or Local Engine 127.0.0.1.
        assertTrue(
            ExternalLinkPolicy.decide("$tunnelB/", currentOrigin = tunnelA, localOrigin = local, activeTunnelOrigin = tunnelA)
                is ExternalLinkPolicy.Decision.Blocked,
        )
        assertTrue(
            ExternalLinkPolicy.decide("$local/", currentOrigin = tunnelA, localOrigin = local, activeTunnelOrigin = tunnelA)
                is ExternalLinkPolicy.Decision.Blocked,
        )
        // Direct remote host cannot probe Tunnel A.
        assertTrue(
            ExternalLinkPolicy.decide("$tunnelA/", currentOrigin = origin, localOrigin = local, activeTunnelOrigin = tunnelA)
                is ExternalLinkPolicy.Decision.Blocked,
        )
    }
}
