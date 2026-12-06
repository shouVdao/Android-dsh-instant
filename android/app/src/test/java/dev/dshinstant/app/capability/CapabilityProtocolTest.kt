package dev.dshinstant.app.capability

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class CapabilityProtocolTest {
    @Test
    fun `parses a valid request frame`() {
        val frame = CapabilityProtocol.parse(
            """{"kind":"request","protocolVersion":1,"id":7,"method":"files.pickDocument",""" +
                """"params":{"mimeTypes":["image/*"]},"timeoutMs":60000}""",
        )
        assertTrue(frame is CapabilityParse.Ok)
        val request = (frame as CapabilityParse.Ok).frame as CapabilityFrame.Request
        assertEquals(7, request.id)
        assertEquals("files.pickDocument", request.method)
        assertEquals("image/*", request.params?.optJSONArray("mimeTypes")?.optString(0))
    }

    @Test
    fun `parses cancel with optional reason`() {
        val frame = CapabilityProtocol.parse(
            """{"kind":"cancel","protocolVersion":1,"id":3,"reason":"aborted"}""",
        )
        val cancel = (frame as CapabilityParse.Ok).frame as CapabilityFrame.Cancel
        assertEquals(3, cancel.id)
        assertEquals("aborted", cancel.reason)
    }

    @Test
    fun `rejects unsupported protocol version`() {
        val frame = CapabilityProtocol.parse(
            """{"kind":"request","protocolVersion":2,"id":1,"method":"device.info"}""",
        )
        assertTrue(frame is CapabilityParse.Failure)
    }

    @Test
    fun `rejects non positive request ids`() {
        for (id in listOf("0", "-1", "1.5", "\"1\"")) {
            val frame = CapabilityProtocol.parse(
                """{"kind":"request","protocolVersion":1,"id":$id,"method":"device.info"}""",
            )
            assertTrue("id=$id", frame is CapabilityParse.Failure)
        }
    }

    @Test
    fun `rejects methods outside the dotted lowercase grammar`() {
        for (method in listOf("Device.Info", "device", "device..info", "device.info;drop")) {
            val frame = CapabilityProtocol.parse(
                """{"kind":"request","protocolVersion":1,"id":1,"method":"$method"}""",
            )
            assertTrue("method=$method", frame is CapabilityParse.Failure)
        }
    }

    @Test
    fun `rejects response frames because the host is the server`() {
        val frame = CapabilityProtocol.parse(
            """{"kind":"response","protocolVersion":1,"id":1,"result":{}}""",
        )
        assertTrue(frame is CapabilityParse.Failure)
    }

    @Test
    fun `rejects non object params`() {
        val frame = CapabilityProtocol.parse(
            """{"kind":"request","protocolVersion":1,"id":1,"method":"device.info","params":[]}""",
        )
        assertTrue(frame is CapabilityParse.Failure)
    }

    @Test
    fun `rejects timeouts outside the accepted range`() {
        val frame = CapabilityProtocol.parse(
            """{"kind":"request","protocolVersion":1,"id":1,"method":"device.info","timeoutMs":0}""",
        )
        assertTrue(frame is CapabilityParse.Failure)
    }

    @Test
    fun `serializes response frames`() {
        val line = CapabilityProtocol.response(4, JSONObject().put("posted", true))
        val json = JSONObject(line)
        assertEquals("response", json.getString("kind"))
        assertEquals(1, json.getInt("protocolVersion"))
        assertEquals(4, json.getInt("id"))
        assertTrue(json.getJSONObject("result").getBoolean("posted"))
    }

    @Test
    fun `serializes error frames with a null id`() {
        val json = JSONObject(
            CapabilityProtocol.error(null, CapabilityContract.ERROR_BAD_REQUEST, "bad frame"),
        )
        assertEquals("error", json.getString("kind"))
        assertTrue(json.isNull("id"))
        assertEquals(CapabilityContract.ERROR_BAD_REQUEST, json.getJSONObject("error").getString("code"))
    }

    @Test
    fun `serializes event frames without payload`() {
        val json = JSONObject(
            CapabilityProtocol.event(CapabilityContract.EVENT_NOTIFICATION_CLICKED, null),
        )
        assertEquals("event", json.getString("kind"))
        assertEquals(CapabilityContract.EVENT_NOTIFICATION_CLICKED, json.getString("event"))
        assertTrue(!json.has("payload"))
    }
}
