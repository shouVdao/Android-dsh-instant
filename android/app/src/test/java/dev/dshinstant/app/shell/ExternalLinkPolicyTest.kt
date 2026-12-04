package dev.dshinstant.app.shell

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ExternalLinkPolicyTest {
    private val origin = "http://10.33.62.36:3080"

    private fun decide(url: String, currentOrigin: String? = origin): ExternalLinkPolicy.Decision =
        ExternalLinkPolicy.decide(url, currentOrigin)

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
}
