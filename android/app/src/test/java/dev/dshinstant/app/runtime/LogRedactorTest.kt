package dev.dshinstant.app.runtime

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The §5.3 redaction acceptance: credentials are masked, while the fields a
 * failed start is diagnosed with stay readable.
 */
class LogRedactorTest {
    private val redactor = LogRedactor()

    @Test
    fun keepsLoopbackPortStatusAndTimestampReadable() {
        val line = "127.0.0.1:41234 status=200 ok=1 err=0 2026-12-04T10:00:00Z"

        assertEquals(line, redactor.normalize(line))
    }

    @Test
    fun keepsShortQueryValuesReadable() {
        assertEquals("GET /?token=0 ok", redactor.normalize("GET /?token=0 ok"))
        assertEquals("retries=0", redactor.normalize("retries=0"))
    }

    @Test
    fun masksBearerTokens() {
        assertEquals(
            "Authorization: Bearer <redacted>",
            redactor.normalize("Authorization: Bearer sk-test-1234567890"),
        )
        assertEquals("request with Bearer <redacted>", redactor.normalize("request with Bearer abc.def-123456"))
    }

    @Test
    fun masksApiKeysAnywhere() {
        assertEquals("key <redacted> used", redactor.normalize("key sk-test-1234567890 used"))
        assertEquals("x-api-key: <redacted>", redactor.normalize("x-api-key: ABCDEF1234567890"))
    }

    @Test
    fun masksOneShotTokenQueryParameters() {
        assertEquals(
            "GET /?token=<redacted> 200",
            redactor.normalize("GET /?token=abcdef12345678 200"),
        )
        assertEquals(
            "/callback?access_token=<redacted>&next=1",
            redactor.normalize("/callback?access_token=abcdef12345678&next=1"),
        )
    }

    @Test
    fun masksCookieHeaders() {
        assertEquals(
            "Set-Cookie: <redacted>",
            redactor.normalize("Set-Cookie: dsh_android_session=abc123; Path=/; HttpOnly"),
        )
        assertEquals(
            "dsh-android-session=<redacted>",
            redactor.normalize("dsh-android-session=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"),
        )
    }

    @Test
    fun masksDynamicallyRegisteredSecrets() {
        val dynamic = LogRedactor()
        val secret = "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB"
        dynamic.addSecret(secret)
        assertEquals("leaked=<redacted>", dynamic.normalize("leaked=$secret"))
    }

    @Test
    fun masksInjectedSecretsLongEnoughToMatter() {
        val injected = LogRedactor(knownSecrets = listOf("s3cret-token-value", "short"))

        assertEquals("env has <redacted>", injected.normalize("env has s3cret-token-value"))
        // Shorter values are too likely to be ordinary words.
        assertEquals("a short word", injected.normalize("a short word"))
    }

    @Test
    fun keepsAMonotonicSequenceAcrossCapacityEviction() {
        val ring = LogRedactor(capacity = 3)
        repeat(5) { index -> ring.append("line $index") }

        assertEquals(3, ring.size())
        assertEquals(listOf(3L, 4L, 5L), ring.snapshot().map { entry -> entry.seq })
        ring.clear()
        assertEquals(6L, ring.append("after clear").seq)
    }

    @Test
    fun truncatesPathologicalLines() {
        val normalized = redactor.normalize("x".repeat(3000))

        assertTrue(normalized.length < 2200)
        assertTrue(normalized.contains("…(+"))
        assertFalse(normalized.contains(" ".repeat(10)))
    }

    @Test
    fun stripsCarriageReturnsButKeepsTheRest() {
        assertEquals("boot ok", redactor.normalize("boot ok\r"))
    }
}
