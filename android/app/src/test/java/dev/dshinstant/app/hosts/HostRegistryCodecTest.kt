package dev.dshinstant.app.hosts

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class HostRegistryCodecTest {
    private val direct = HostEntry.Direct(
        id = "h-10-33-62-36-3080",
        name = "10.33.62.36:3080",
        origin = "http://10.33.62.36:3080",
        lastUsedAt = "2026-12-04T17:10:00Z",
    )

    @Test
    fun renderAndParseRoundTrip() {
        val registry = HostRegistry(listOf(direct), "2026-12-04T17:10:00Z")
        val parsed = HostRegistryCodec.parse(HostRegistryCodec.render(registry))
        assertEquals(1, parsed.hosts.size)
        val host = parsed.hosts.single() as HostEntry.Direct
        assertEquals(direct.id, host.id)
        assertEquals(direct.name, host.name)
        assertEquals(direct.origin, host.origin)
        assertEquals(direct.lastUsedAt, host.lastUsedAt)
        assertEquals("2026-12-04T17:10:00Z", parsed.updatedAt)
    }

    @Test
    fun renderedDocumentOnlyCarriesSchemaFields() {
        val text = HostRegistryCodec.render(HostRegistry(listOf(direct)))
        val root = JSONObject(text)
        assertEquals(setOf("schemaVersion", "hosts"), root.keys().asSequence().toSet())
        assertEquals(1, root.getInt("schemaVersion"))
        val host = root.getJSONArray("hosts").getJSONObject(0)
        assertEquals(
            setOf("id", "name", "kind", "transportType", "origin", "lastUsedAt"),
            host.keys().asSequence().toSet(),
        )
        assertEquals("remote", host.getString("kind"))
        assertEquals("direct", host.getString("transportType"))
    }

    @Test
    fun credentialTotingFieldsRejectTheWholeDocument() {
        val text = """
            {"schemaVersion":1,"hosts":[{"id":"h-1","name":"x","kind":"remote","transportType":"direct",
             "origin":"http://10.0.0.2:3080","token":"secret"}]}
        """.trimIndent()
        val error = assertThrows(HostRegistryException::class.java) { HostRegistryCodec.parse(text) }
        assertTrue(error.message.orEmpty().contains("forbidden"))
    }

    @Test
    fun unknownAndDuplicateFieldsRejectTheWholeDocument() {
        assertThrows(HostRegistryException::class.java) {
            HostRegistryCodec.parse("""{"schemaVersion":1,"hosts":[],"extra":true}""")
        }
        assertThrows(HostRegistryException::class.java) {
            HostRegistryCodec.parse(
                """{"schemaVersion":1,"hosts":[
                    {"id":"h-1","name":"a","kind":"remote","transportType":"direct","origin":"http://10.0.0.2:3080"},
                    {"id":"h-1","name":"b","kind":"remote","transportType":"direct","origin":"http://10.0.0.3:3080"}]}""",
            )
        }
        assertThrows(HostRegistryException::class.java) {
            HostRegistryCodec.parse("""{"schemaVersion":2,"hosts":[]}""")
        }
    }

    @Test
    fun nonCanonicalOriginsAreRejected() {
        listOf(
            "http://10.0.0.2:3080/session/1",
            "http://10.0.0.2:3080/?token=a",
            "http://10.0.0.2:3080/#x",
            "http://u:p@10.0.0.2:3080",
            "ws://10.0.0.2:3080",
        ).forEach { origin ->
            val text = """{"schemaVersion":1,"hosts":[
                {"id":"h-1","name":"a","kind":"remote","transportType":"direct","origin":"$origin"}]}"""
            assertThrows("origin $origin must be rejected", HostRegistryException::class.java) {
                HostRegistryCodec.parse(text)
            }
        }
    }

    @Test
    fun localHostMustStayOnLoopback() {
        assertThrows(HostRegistryException::class.java) {
            HostRegistryCodec.parse(
                """{"schemaVersion":1,"hosts":[
                    {"id":"local-engine","name":"local","kind":"local","transportType":"local","origin":"http://10.0.0.2:3080"}]}""",
            )
        }
        val ok = HostRegistryCodec.parse(
            """{"schemaVersion":1,"hosts":[
                {"id":"local-engine","name":"local","kind":"local","transportType":"local","origin":"http://127.0.0.1:3080"}]}""",
        )
        assertTrue(ok.hosts.single() is HostEntry.Local)
    }

    @Test
    fun tooManyHostsAreRejected() {
        val entries = (0 until HostRegistryCodec.MAX_HOSTS + 1).joinToString(",") { index ->
            """{"id":"h-$index","name":"h","kind":"remote","transportType":"direct","origin":"http://10.0.0.${index % 250 + 1}:3080"}"""
        }
        assertThrows(HostRegistryException::class.java) {
            HostRegistryCodec.parse("""{"schemaVersion":1,"hosts":[$entries]}""")
        }
    }

    @Test
    fun unsupportedTransportIsRejectedInsteadOfGuessed() {
        assertThrows(HostRegistryException::class.java) {
            HostRegistryCodec.parse(
                """{"schemaVersion":1,"hosts":[
                    {"id":"h-1","name":"a","kind":"remote","transportType":"ssh-tunnel","origin":"http://10.0.0.2:3080"}]}""",
            )
        }
    }

    @Test
    fun sshTunnelAndCustomHostsRoundTripAndEnforceUniqueLoopbackIp() {
        val tunnelA = HostEntry.SshTunnel(
            id = "ssh-workstation-a",
            name = "Workstation A",
            loopbackIp = "127.0.1.10",
            remoteOrigin = "http://127.0.0.1:3081",
            transport = SshTransportConfig(
                sshHost = "192.168.1.50",
                sshPort = 22,
                sshUser = "alice",
                remotePort = 3081,
                identityRef = "workstation-key",
                localPort = 41081,
            ),
            lastUsedAt = "2026-12-06T01:00:00Z",
        )
        val custom = HostEntry.Custom(
            id = "relay-laptop",
            name = "Relay Laptop",
            transportType = "relay",
            loopbackIp = "127.0.1.11",
            transport = mapOf("room" to "abc", "retries" to 3, "tls" to true),
        )
        val rendered = HostRegistryCodec.render(HostRegistry(listOf(tunnelA, custom)))
        val parsed = HostRegistryCodec.parse(rendered)
        assertEquals(2, parsed.hosts.size)
        assertEquals(tunnelA, parsed.hosts[0])
        assertTrue(parsed.hosts[1] is HostEntry.Custom)

        // Duplicate 127.0.1.x IP across two tunnel hosts is rejected.
        assertThrows(HostRegistryException::class.java) {
            HostRegistryCodec.parse(
                """{"schemaVersion":1,"hosts":[
                    {"id":"ssh-a","name":"A","kind":"remote","transportType":"ssh-tunnel","loopbackIp":"127.0.1.5","remoteOrigin":"http://127.0.0.1:3081","transport":{"sshHost":"10.0.0.2","sshPort":22,"sshUser":"alice","remotePort":3081}},
                    {"id":"ssh-b","name":"B","kind":"remote","transportType":"ssh-tunnel","loopbackIp":"127.0.1.5","remoteOrigin":"http://127.0.0.1:3082","transport":{"sshHost":"10.0.0.2","sshPort":22,"sshUser":"alice","remotePort":3082}}
                ]}""",
            )
        }

        // 127.0.0.1 is forbidden as a tunnel loopbackIp.
        assertThrows(HostRegistryException::class.java) {
            HostRegistryCodec.parse(
                """{"schemaVersion":1,"hosts":[
                    {"id":"ssh-a","name":"A","kind":"remote","transportType":"ssh-tunnel","loopbackIp":"127.0.0.1","remoteOrigin":"http://127.0.0.1:3081","transport":{"sshHost":"10.0.0.2","sshPort":22,"sshUser":"alice","remotePort":3081}}
                ]}""",
            )
        }
    }
}
