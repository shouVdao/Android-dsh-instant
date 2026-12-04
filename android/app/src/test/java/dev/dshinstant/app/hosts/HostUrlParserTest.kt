package dev.dshinstant.app.hosts

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class HostUrlParserTest {
    private fun ok(raw: String): HostParseResult.Ok {
        val result = HostUrlParser.parse(raw)
        assertTrue("expected $raw to parse, got $result", result is HostParseResult.Ok)
        return result as HostParseResult.Ok
    }

    private fun rejected(raw: String): HostParseResult.Rejected {
        val result = HostUrlParser.parse(raw)
        assertTrue("expected $raw to be rejected, got $result", result is HostParseResult.Rejected)
        return result as HostParseResult.Rejected
    }

    @Test
    fun bareLanAddressGetsHttpAndKeepsThePort() {
        assertEquals("http://10.33.62.36:3080", ok("10.33.62.36:3080").origin)
        assertEquals("http://192.168.1.20:3080", ok("http://192.168.1.20:3080").origin)
        assertEquals("http://192.168.1.20:3080", ok("  http://192.168.1.20:3080/  ").origin)
    }

    @Test
    fun defaultPortsAreDroppedAndNamedHostsKeepTheirLabel() {
        assertEquals("https://dsh.example.com", ok("https://dsh.example.com:443").origin)
        assertEquals("http://dsh.example.com", ok("http://dsh.example.com:80").origin)
        assertEquals("http://dsh.example.com:8080", ok("http://dsh.example.com:8080").origin)
        assertEquals("http://dsh.example.com", ok("HTTP://DSH.Example.COM./").origin)
    }

    @Test
    fun pathAndQueryAreStrippedButALoginLinkIsRememberedAsOneShot() {
        assertEquals("http://10.33.62.36:3080", ok("http://10.33.62.36:3080/session/abc#turn").origin)
        val token = ok("http://10.33.62.36:3080/?token=abc123")
        assertEquals("http://10.33.62.36:3080", token.origin)
        assertEquals("http://10.33.62.36:3080/?token=abc123", token.oneShotLoginUrl)
        val login = ok("10.33.62.36:3080/?login=qr")
        assertEquals("http://10.33.62.36:3080/?login=qr", login.oneShotLoginUrl)
        assertNull(ok("http://10.33.62.36:3080/?theme=dark").oneShotLoginUrl)
    }

    @Test
    fun ipv6LiteralIsBracketedAndNormalised() {
        assertEquals("http://[fd00::5]:3080", ok("[fd00::5]:3080").origin)
        assertEquals("http://[fd00::5]", ok("http://[FD00::5]").origin)
    }

    @Test
    fun loopbackAndWildcardAreRefused() {
        listOf("127.0.0.1:3080", "localhost:3080", "http://localhost:3080", "0.0.0.0:3080", "[::1]:3080")
            .forEach { rejected(it) }
    }

    @Test
    fun nonHttpSchemesAreRefused() {
        listOf(
            "javascript:alert(1)",
            "file:///etc/hosts",
            "content://com.android.providers.contacts/contacts",
            "data:text/html,<h1>x</h1>",
            "intent://scan/#Intent;scheme=zxing;end",
            "mailto:a@b.c",
            "ftp://host/file",
        ).forEach { rejected(it) }
    }

    @Test
    fun userinfoAndBadPortsAreRefused() {
        rejected("http://user:secret@10.33.62.36:3080")
        rejected("http://token@10.33.62.36:3080")
        rejected("http://10.33.62.36:0")
        rejected("http://10.33.62.36:99999")
    }

    @Test
    fun unusableHostsAreRefused() {
        rejected("")
        rejected("   ")
        rejected("http://")
        rejected("http://exa mple.com")
    }

    @Test
    fun seedIdStaysInsideTheSchemaSlugPattern() {
        val pattern = Regex("^[a-z][a-z0-9-]{2,31}$")
        listOf(
            "http://10.33.62.36:3080",
            "http://my-laptop:3080",
            "http://[fd00::5]:3080",
            "https://dsh.example.com",
        ).forEach { origin ->
            val seed = HostUrlParser.seedId(origin)
            assertTrue("seed '$seed' must match the hostId slug pattern", pattern.matches(seed))
        }
    }

    @Test
    fun canonicalOriginRejectsAnythingButABareOrigin() {
        assertEquals("http://10.33.62.36:3080", HostUrlParser.canonicalOrigin("http://10.33.62.36:3080"))
        assertEquals("http://10.33.62.36:3080", HostUrlParser.canonicalOrigin("http://10.33.62.36:3080/"))
        assertNull(HostUrlParser.canonicalOrigin("http://10.33.62.36:3080/path"))
        assertNull(HostUrlParser.canonicalOrigin("http://10.33.62.36:3080/?a=1"))
        assertNull(HostUrlParser.canonicalOrigin("http://10.33.62.36:3080/#frag"))
        assertNull(HostUrlParser.canonicalOrigin("http://u:p@10.33.62.36:3080"))
        assertNull(HostUrlParser.canonicalOrigin("http://127.0.0.1:3080"))
        assertNull(HostUrlParser.canonicalOrigin("ws://10.33.62.36:3080"))
    }
}
