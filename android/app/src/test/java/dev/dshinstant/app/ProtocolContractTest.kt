package dev.dshinstant.app

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Contract tests for the mirrored protocol schemas.
 *
 * The documents under `src/test/resources/protocol-schemas` are copies of the
 * `packages/android-protocol/schema` files (produced by `pnpm run sync:schemas`,
 * verified in CI by `pnpm run check:schemas`). These tests keep the Kotlin side honest
 * about the decisions Android code cannot express through TypeScript: the loopback
 * tunnel range, the discriminator constants of each frame, and the absence of inline
 * credential material.
 */
class ProtocolContractTest {
    private fun schema(fileName: String): JSONObject {
        val stream = checkNotNull(javaClass.classLoader?.getResourceAsStream("protocol-schemas/$fileName")) {
            "missing classpath resource protocol-schemas/$fileName — run `pnpm run sync:schemas`"
        }
        return stream.use { JSONObject(String(it.readBytes(), Charsets.UTF_8)) }
    }

    /** Resolves a local `#/$defs/<name>` reference one level (the mirrors only use local refs). */
    private fun schemaDef(schema: JSONObject, ref: String): JSONObject {
        val prefix = "#/\$defs/"
        assertTrue("unexpected non-local reference $ref", ref.startsWith(prefix))
        return schema.getJSONObject("\$defs").getJSONObject(ref.removePrefix(prefix))
    }

    /** Reads `<field>.const` for every `oneOf` branch, following `#/$defs/...` refs. */
    private fun discriminators(schema: JSONObject, field: String): Set<String> {
        val oneOf = schema.getJSONArray("oneOf")
        return (0 until oneOf.length()).map { index ->
            val branch = oneOf.getJSONObject(index)
            val node = if (branch.has("\$ref")) schemaDef(schema, branch.getString("\$ref")) else branch
            node.getJSONObject("properties").getJSONObject(field).getString("const")
        }.toSet()
    }

    @Test
    fun shipsEveryProtocolSchemaWithDraft2020AndStableId() {
        val files = listOf("capability-ipc.schema.json", "host-auth.schema.json", "hosts.schema.json")
        val ids = mutableSetOf<String>()

        for (file in files) {
            val schema = schema(file)
            assertEquals(
                "https://json-schema.org/draft/2020-12/schema",
                schema.getString("\$schema"),
            )
            assertTrue("\$id of $file should end with the file name", schema.getString("\$id").endsWith(file))
            assertTrue("duplicate \$id for $file", ids.add(schema.getString("\$id")))
            assertNotNull("$file should declare a type", schema.optString("type", "object"))
        }
    }

    @Test
    fun hostAuthSchemaCoversEveryFrameTheHostMayEmit() {
        val frameTypes = discriminators(schema("host-auth.schema.json"), "type")

        assertEquals(
            setOf("starting", "auth-credential", "ready", "fatal", "shutdown", "shutdown-complete"),
            frameTypes,
        )
    }

    @Test
    fun capabilityIpcSchemaCoversTheFiveEnvelopeKinds() {
        val kinds = discriminators(schema("capability-ipc.schema.json"), "kind")

        assertEquals(setOf("request", "response", "error", "event", "cancel"), kinds)
    }

    @Test
    fun loopbackPatternAcceptsOnlyTheDedicatedSlash24() {
        val pattern = schema("hosts.schema.json")
            .getJSONObject("\$defs")
            .getJSONObject("loopbackIp")
            .getString("pattern")
        val regex = Regex(pattern)

        for (ip in listOf("127.0.1.1", "127.0.1.42", "127.0.1.254")) {
            assertTrue("$ip must match the tunnel range", regex.matches(ip))
        }
        for (ip in listOf("127.0.0.1", "127.0.1.0", "127.0.1.255", "127.0.2.3", "10.0.0.4", "localhost")) {
            assertTrue("$ip must not match the tunnel range", !regex.matches(ip))
        }
    }

    @Test
    fun hostRegistryForbidsInlineCredentialMaterial() {
        val branches = schema("hosts.schema.json")
            .getJSONObject("\$defs")
            .getJSONObject("secretKeyName")
            .getJSONObject("not")
            .getJSONArray("anyOf")

        assertEquals("every forbidden credential word needs its own branch", 7, branches.length())
    }
}
