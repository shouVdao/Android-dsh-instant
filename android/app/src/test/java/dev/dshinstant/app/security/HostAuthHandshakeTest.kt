package dev.dshinstant.app.security

import dev.dshinstant.app.runtime.HostFrame
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class HostAuthHandshakeTest {
    @Test
    fun generatesCanonical256BitBase64UrlCredentials() {
        val first = HostAuthHandshake.generateCredential()
        val second = HostAuthHandshake.generateCredential()
        try {
            val s1 = String(first)
            val s2 = String(second)
            assertEquals(43, s1.length)
            assertEquals(43, s2.length)
            assertTrue(HostAuthHandshake.isValidCredential(s1))
            assertTrue(HostAuthHandshake.isValidCredential(s2))
            assertNotEquals(s1, s2)
        } finally {
            HostAuthHandshake.wipe(first)
            HostAuthHandshake.wipe(second)
        }
        assertTrue(first.all { it == '\u0000' })
    }

    @Test
    fun rejectsMalformedOrNonCanonicalCredentials() {
        assertFalse(HostAuthHandshake.isValidCredential(null))
        assertFalse(HostAuthHandshake.isValidCredential(""))
        assertFalse(HostAuthHandshake.isValidCredential("A".repeat(42)))
        assertFalse(HostAuthHandshake.isValidCredential("A".repeat(44)))
        assertFalse(HostAuthHandshake.isValidCredential("A".repeat(42) + "+"))
        // 43rd base64url char 'B' has non-zero unused trailing bits -> non-canonical
        assertFalse(HostAuthHandshake.isValidCredential("A".repeat(42) + "B"))
        assertTrue(HostAuthHandshake.isValidCredential("A".repeat(43)))
    }

    @Test
    fun stateMachineIssuesSingleCredentialAndWipesOnClear() {
        val machine = HostAuthHandshake.StateMachine(clock = { 1_700_000_000_000L })
        val frameJson = machine.onStarting(HostFrame.Starting(1, 4242L, "0.2.3-alpha.3"))
        val parsed = JSONObject(frameJson)

        assertEquals("auth-credential", parsed.getString("type"))
        assertEquals(1, parsed.getInt("protocolVersion"))
        assertTrue(parsed.getBoolean("singleUse"))
        val credential = parsed.getString("credential")
        assertTrue(HostAuthHandshake.isValidCredential(credential))
        assertEquals(HostAuthHandshake.StateMachine.Phase.CREDENTIAL_SENT, machine.currentPhase)

        // Duplicate starting frame must be rejected.
        try {
            machine.onStarting(HostFrame.Starting(1, 4242L, "0.2.3-alpha.3"))
            fail("expected duplicate starting to fail")
        } catch (_: IllegalStateException) {
            // Expected.
        }

        val session = machine.onReady(HostFrame.Ready("127.0.0.1", 39123, "web", 4242L))
        assertEquals("127.0.0.1", session.host)
        assertEquals(39123, session.port)
        assertEquals(4242L, session.pid)
        val copied = session.copyCredential()
        assertNotNull(copied)
        assertEquals(credential, String(copied!!))
        HostAuthHandshake.wipe(copied)

        session.wipe()
        assertTrue(session.isWiped)
        assertNull(session.copyCredential())

        machine.clear()
        assertEquals(HostAuthHandshake.StateMachine.Phase.CLOSED, machine.currentPhase)
        assertNull(machine.credentialCopyForRedaction())
    }

    @Test
    fun stateMachineRejectsReadyBeforeStartingOrNonLoopbackBind() {
        val fresh = HostAuthHandshake.StateMachine()
        try {
            fresh.onReady(HostFrame.Ready("127.0.0.1", 41234, "web", 1L))
            fail("expected ready before starting to fail")
        } catch (_: IllegalStateException) {
            // Expected.
        }

        val started = HostAuthHandshake.StateMachine()
        started.onStarting(HostFrame.Starting(1, 100L, null))
        try {
            started.onReady(HostFrame.Ready("0.0.0.0", 41234, "web", 100L))
            fail("expected 0.0.0.0 bind to be rejected")
        } catch (_: IllegalStateException) {
            // Expected.
        }
        try {
            started.onReady(HostFrame.Ready("127.0.0.1", 80, "web", 100L))
            fail("expected privileged port to be rejected")
        } catch (_: IllegalStateException) {
            // Expected.
        }
        started.clear()
    }
}
