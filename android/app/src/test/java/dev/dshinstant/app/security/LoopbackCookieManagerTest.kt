package dev.dshinstant.app.security

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class LoopbackCookieManagerTest {
    private class RecordingCookieStore(
        initial: Map<String, String> = emptyMap(),
    ) : LoopbackCookieManager.CookieStore {
        val existing: MutableMap<String, String> = initial.toMutableMap()
        val writes: MutableList<Pair<String, String>> = mutableListOf()
        var flushCount: Int = 0

        override fun getCookie(url: String): String? = existing[url]

        override fun setCookie(url: String, value: String) {
            writes += url to value
        }

        override fun flush() {
            flushCount += 1
        }
    }

    @Test
    fun clearsStaleCookiesThenInstallsHttpOnlySameSiteStrictCookieAndFlushes() {
        val store = RecordingCookieStore(
            mapOf(
                "http://127.0.0.1/" to "dsh-android-session=old; dsh-auth-3080=stale1; dsh-auth-4000=stale2; unrelated=keep",
            ),
        )
        val manager = LoopbackCookieManager(store)
        val credential = HostAuthHandshake.generateCredential()
        val secret = String(credential)
        try {
            val url = manager.installSessionCookie("127.0.0.1", 41234, credential)
            assertEquals("http://127.0.0.1:41234/", url)
            assertFalse("URL must never carry a token query", url.contains("token"))
            assertFalse("URL must never carry the credential", url.contains(secret))

            // Stale dsh-android-session and dsh-auth-* cookies must be expired BEFORE the new cookie is set.
            val installIndex = store.writes.indexOfLast { (u, v) ->
                u == "http://127.0.0.1:41234/" && v.startsWith("dsh-android-session=$secret;")
            }
            assertTrue("expected session cookie write", installIndex > 0)
            val installedCookie = store.writes[installIndex].second
            assertTrue(installedCookie.contains("Path=/"))
            assertTrue(installedCookie.contains("HttpOnly"))
            assertTrue(installedCookie.contains("SameSite=Strict"))

            val beforeInstall = store.writes.subList(0, installIndex)
            assertTrue(beforeInstall.any { (_, v) -> v.startsWith("dsh-auth-3080=;") && v.contains("Max-Age=0") })
            assertTrue(beforeInstall.any { (_, v) -> v.startsWith("dsh-auth-4000=;") && v.contains("Max-Age=0") })
            assertTrue(beforeInstall.any { (_, v) -> v.startsWith("dsh-android-session=;") && v.contains("Max-Age=0") })
            assertFalse(beforeInstall.any { (_, v) -> v.startsWith("unrelated=") })
            assertTrue(store.flushCount >= 2)
        } finally {
            HostAuthHandshake.wipe(credential)
        }
    }

    @Test
    fun rejectsNonLoopbackOriginOrInvalidCredential() {
        val manager = LoopbackCookieManager(RecordingCookieStore())
        val valid = HostAuthHandshake.generateCredential()
        try {
            try {
                manager.installSessionCookie("0.0.0.0", 41234, valid)
                fail("expected non-loopback host rejection")
            } catch (_: IllegalArgumentException) {
                // Expected.
            }
            try {
                manager.installSessionCookie("127.0.0.1", 41234, "too-short".toCharArray())
                fail("expected invalid credential rejection")
            } catch (_: IllegalArgumentException) {
                // Expected.
            }
        } finally {
            HostAuthHandshake.wipe(valid)
        }
    }

    @Test
    fun clearLoopbackCookiesExpiresSessionEvenWhenGetCookieIsNull() {
        val store = RecordingCookieStore()
        val manager = LoopbackCookieManager(store)
        manager.clearLoopbackCookies(45678)

        assertTrue(
            store.writes.any { (url, value) ->
                url == "http://127.0.0.1:45678/" &&
                    value.startsWith("dsh-android-session=;") &&
                    value.contains("Max-Age=0") &&
                    value.contains("HttpOnly") &&
                    value.contains("SameSite=Strict")
            },
        )
        assertEquals(1, store.flushCount)
    }
}
