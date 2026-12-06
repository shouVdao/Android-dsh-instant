package dev.dshinstant.app.runtime

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Wire contracts between the two processes: the JSON form of [RuntimeState] and
 * the `android-protocol` host-auth frames that travel on the private socket.
 *
 * Decoders must never throw, because an older UI process can receive a message
 * from a newer `:host` (and task 05 adds frames to the same stream).
 */
class RuntimeProtocolTest {
    @Test
    fun roundTripsEveryState() {
        val states = listOf(
            RuntimeState.NotInstalled,
            RuntimeState.Installing(InstallPhase.EXTRACTING, 0.42f),
            RuntimeState.Installed("0.2.3-alpha.3"),
            RuntimeState.Starting,
            RuntimeState.Running("127.0.0.1", 41234, 4242L),
            RuntimeState.Stopping,
            RuntimeState.Failed(FailureCode.HANDSHAKE_TIMEOUT, "the host never reported ready"),
        )

        states.forEach { state ->
            assertEquals(state, RuntimeStateCodec.decode(RuntimeStateCodec.encode(state)))
        }
    }

    @Test
    fun decodesUnknownOrMalformedStatesAsNull() {
        assertNull(RuntimeStateCodec.decode(null))
        assertNull(RuntimeStateCodec.decode(""))
        assertNull(RuntimeStateCodec.decode("not json"))
        assertNull(RuntimeStateCodec.decode("""{"state":"from-the-future"}"""))
        assertNull(RuntimeStateCodec.decode("""{"state":"running","host":"127.0.0.1","port":0,"pid":1}"""))
        assertNull(RuntimeStateCodec.decode("""{"state":"installing","phase":"unknown-phase"}"""))
        assertNull(RuntimeStateCodec.decode("""{"state":"installed"}"""))
    }

    @Test
    fun clampsInstallProgressAndDefaultsUnknownFailureCodes() {
        val installing = RuntimeStateCodec.decode("""{"state":"installing","phase":"extracting","progress":7}""")
        assertEquals(RuntimeState.Installing(InstallPhase.EXTRACTING, 1f), installing)

        val failed = RuntimeStateCodec.decode("""{"state":"failed","code":"brand-new","message":""}""")
        assertEquals(RuntimeState.Failed(FailureCode.INSTALL_FAILED, FailureCode.INSTALL_FAILED.wire), failed)
    }

    @Test
    fun wireNamesMatchTheAndroidProtocolDocument() {
        assertEquals("verifying-archive", InstallPhase.VERIFYING_ARCHIVE.wire)
        assertEquals("extracting", InstallPhase.EXTRACTING.wire)
        assertEquals("verifying-manifest", InstallPhase.VERIFYING_MANIFEST.wire)
        assertEquals("committing", InstallPhase.COMMITTING.wire)
        assertEquals("cleaning", InstallPhase.CLEANING.wire)
        assertEquals(InstallPhase.COMMITTING, InstallPhase.fromWire("committing"))
        assertNull(InstallPhase.fromWire("nope"))

        assertEquals(FailureCode.HANDSHAKE_TIMEOUT, FailureCode.fromWire("handshake-timeout"))
        assertEquals(FailureCode.PROCESS_EXITED, FailureCode.fromWire("process-exited"))
        assertNull(FailureCode.fromWire(null))
    }

    @Test
    fun parsesStartingAndReadyFrames() {
        val starting = HostFrameCodec.parse(
            """{"type":"starting","protocolVersion":1,"hostId":"h","pid":123,"startedAt":"2026-12-05T00:00:00Z","runtimeVersion":"0.2.3-alpha.3"}""",
        )
        assertEquals(HostFrame.Starting(1, 123L, "0.2.3-alpha.3"), starting)

        val ready = HostFrameCodec.parse("""{"type":"ready","host":"127.0.0.1","port":38291,"profile":"web"}""")
        assertEquals(HostFrame.Ready("127.0.0.1", 38291, "web", null), ready)

        val readyWithPid = HostFrameCodec.parse("""{"type":"ready","host":"127.0.0.1","port":1,"pid":99}""")
        assertEquals(HostFrame.Ready("127.0.0.1", 1, null, 99L), readyWithPid)
    }

    @Test
    fun ignoresFramesFromLaterProtocolTasksAndMalformedLines() {
        // Task 05 adds auth-credential to this stream; task 04 must not choke on it.
        assertNull(HostFrameCodec.parse("""{"type":"auth-credential","credential":"abc"}"""))
        assertNull(HostFrameCodec.parse(""))
        assertNull(HostFrameCodec.parse("   "))
        assertNull(HostFrameCodec.parse("{"))
        assertNull(HostFrameCodec.parse("""{"type":"ready","port":0}"""))
        assertNull(HostFrameCodec.parse("""{"type":"ready","host":"","port":1}"""))
        assertNull(HostFrameCodec.parse("x".repeat(HostFrameCodec.MAX_FRAME_CHARS + 1)))
    }

    @Test
    fun parsesFailureAndShutdownFrames() {
        assertEquals(
            HostFrame.Fatal("READY_TIMEOUT", "no readiness line"),
            HostFrameCodec.parse("""{"type":"fatal","code":"READY_TIMEOUT","message":"no readiness line"}"""),
        )
        assertEquals(
            HostFrame.Fatal("UNKNOWN", "host reported a fatal error"),
            HostFrameCodec.parse("""{"type":"fatal"}"""),
        )
        assertEquals(
            HostFrame.ShutdownComplete(0, true),
            HostFrameCodec.parse("""{"type":"shutdown-complete","exitCode":0,"clean":true}"""),
        )
    }

    @Test
    fun encodesAShutdownRequestTheHostCanRead() {
        val json = JSONObject(HostFrameCodec.requestShutdown("user stopped the runtime", 5000))

        assertEquals("shutdown", json.getString("type"))
        assertEquals(1, json.getInt("protocolVersion"))
        assertEquals("user stopped the runtime", json.getString("reason"))
        assertEquals(5000, json.getLong("graceMs"))
        assertEquals("shell", json.getString("requestedBy"))
        assertTrue(json.has("type"))
    }
}
