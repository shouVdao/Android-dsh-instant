package dev.dshinstant.app.security

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.ByteArrayInputStream

/**
 * Security tests for [SafeUriPolicy] covering every attack vector listed in Task 05 §5.1(2)
 * as well as dsh go audit A-01, A-02, A-06, and A-07–A-09.
 */
class SafeUriPolicyTest {
    private val ownPkg = "dev.dshinstant.app"

    private val resolver = SafeUriPolicy.ContentProviderResolver { authority ->
        when (authority) {
            "$ownPkg.fileprovider" -> ownPkg
            "$ownPkg.provider" -> ownPkg
            "com.android.providers.media.documents" -> "com.android.providers.media.module"
            "com.external.docs.provider" -> "com.external.docs"
            "com.sneaky.alias" -> ownPkg // provider owned by our app under a different authority
            else -> null
        }
    }

    @Test
    fun rejectsAllRequiredAttackVectorsFromTask05() {
        val attacks = listOf(
            "file:///data/data/$ownPkg/files/dsh-home/.env",
            "FILE:///data/data/$ownPkg/files/dsh-home/.env",
            "content://0@$ownPkg.fileprovider/root/files/.env",
            "content://evil@$ownPkg.provider/secret",
            "content://0%40$ownPkg.fileprovider/root/files/.env",
            "content://non.existent.provider/foo",
            "content://$ownPkg.fileprovider/files/.env",
            "content://$ownPkg/files/.env",
            "content://com.sneaky.alias/files/.env",
            "content://com.external.docs.provider;0@$ownPkg.fileprovider/secret",
            "content:///missing-authority/foo",
            "content://",
            "javascript:alert(1)",
            "http://127.0.0.1:8080/",
            "",
        )

        for (vector in attacks) {
            val decision = SafeUriPolicy.validateExternalContentUri(vector, ownPkg, resolver)
            assertTrue(
                "attack vector must be rejected: $vector (got $decision)",
                decision is SafeUriPolicy.UriDecision.Rejected,
            )
        }
    }

    @Test
    fun allowsLegitimateThirdPartyContentUris() {
        val decision = SafeUriPolicy.validateExternalContentUri(
            "content://com.android.providers.media.documents/document/image%3A42",
            ownPkg,
            resolver,
        )
        assertTrue(decision is SafeUriPolicy.UriDecision.Allowed)
        val allowed = decision as SafeUriPolicy.UriDecision.Allowed
        assertEquals("com.android.providers.media.module", allowed.providerPackage)
    }

    @Test
    fun normalizesAndBlocksPathTraversalAttacks() {
        // Explicit Task 05 §5.1(2) vectors:
        assertEquals("/internal/secret", SafeUriPolicy.normalizePath("/api/../internal/secret"))
        assertEquals("/secret", SafeUriPolicy.normalizePath("/api/%2e%2e/secret"))
        assertFalse(SafeUriPolicy.isPathUnderPrefix("/api/../internal/secret", "/api"))
        assertFalse(SafeUriPolicy.isPathUnderPrefix("/api/%2e%2e/secret", "/api"))
        assertFalse(SafeUriPolicy.isPathUnderPrefix("/api/%2E%2E/secret", "/api"))
        assertFalse(SafeUriPolicy.isPathUnderPrefix("/api/%252e%252e/secret", "/api"))
        assertFalse(SafeUriPolicy.isPathUnderPrefix("/api/..\\internal\\secret", "/api"))
        assertFalse(SafeUriPolicy.isPathUnderPrefix("/api-other/secret", "/api"))
        assertFalse(SafeUriPolicy.isPathUnderPrefix("/api/%00evil", "/api"))
        assertFalse(SafeUriPolicy.isPathUnderPrefix("/api/%ZZ/foo", "/api"))
        assertNull(SafeUriPolicy.normalizePath("/api/%00"))
        assertNull(SafeUriPolicy.normalizePath("/api/%2"))

        // Legitimate subpaths stay allowed:
        assertTrue(SafeUriPolicy.isPathUnderPrefix("/api", "/api"))
        assertTrue(SafeUriPolicy.isPathUnderPrefix("/api/session/list", "/api"))
        assertTrue(SafeUriPolicy.isPathUnderPrefix("/api/v1/../session/list", "/api"))
    }

    @Test
    fun readBoundedEnforcesHardByteLimitWithoutOom() {
        val small = "hello world".toByteArray()
        assertArrayEquals(small, SafeUriPolicy.readBounded(ByteArrayInputStream(small), maxBytes = 16))
        assertArrayEquals(small, SafeUriPolicy.readBounded(ByteArrayInputStream(small), maxBytes = small.size.toLong()))

        val oversized = ByteArray(32_768) { 0x41 }
        try {
            SafeUriPolicy.readBounded(ByteArrayInputStream(oversized), maxBytes = 1024)
            fail("expected ImportTooLargeException")
        } catch (expected: SafeUriPolicy.ImportTooLargeException) {
            assertEquals(1024L, expected.maxBytes)
        }
    }
}
