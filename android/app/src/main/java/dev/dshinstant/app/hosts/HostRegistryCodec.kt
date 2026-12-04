package dev.dshinstant.app.hosts

import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject

/** Thrown when a persisted registry cannot be trusted; the caller starts empty and keeps a backup. */
class HostRegistryException(message: String, cause: Throwable? = null) : Exception(message, cause)

/** In-memory mirror of `hosts.schema.json`. */
data class HostRegistry(
    val hosts: List<HostEntry> = emptyList(),
    val updatedAt: String? = null,
)

/**
 * JSON codec for the host registry.
 *
 * The reader is deliberately strict: a single unknown field, credential-looking key or
 * non-canonical origin rejects the *whole* document. That keeps `hosts.json` a
 * projection of the schema instead of a place where a future bug could park a token.
 * `additionalProperties: false` in the schema makes the same guarantee for the
 * TypeScript mirror.
 */
object HostRegistryCodec {
    const val SCHEMA_VERSION: Int = 1

    /** Same ceiling as `hosts.schema.json` (`hosts.maxItems`). */
    const val MAX_HOSTS: Int = 64

    private val FORBIDDEN_KEY = Regex(
        "(?i)(token|cookie|secret|password|credential|api[-_]?key|authorization)",
    )
    private val ID_SLUG = Regex("^[a-z][a-z0-9-]{2,31}$")
    private val ID_UUID = Regex("^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")

    /** @throws HostRegistryException when [text] is not a trusted registry document. */
    fun parse(text: String): HostRegistry {
        val root = try {
            JSONObject(text)
        } catch (error: JSONException) {
            throw HostRegistryException("hosts.json is not valid JSON", error)
        }

        rejectForbiddenKeys(root, "root")
        for (key in root.keys()) {
            if (key !in ROOT_KEYS) throw HostRegistryException("unknown root field '$key'")
        }
        if (root.optInt("schemaVersion", -1) != SCHEMA_VERSION) {
            throw HostRegistryException("unsupported schemaVersion")
        }
        val array = root.optJSONArray("hosts")
            ?: throw HostRegistryException("hosts must be an array")
        if (array.length() > MAX_HOSTS) throw HostRegistryException("more than $MAX_HOSTS hosts")

        val hosts = ArrayList<HostEntry>(array.length())
        val ids = HashSet<String>()
        for (index in 0 until array.length()) {
            val entry = parseHost(array.optJSONObject(index) ?: throw HostRegistryException("host #$index is not an object"))
            if (!ids.add(entry.id)) throw HostRegistryException("duplicate host id '${entry.id}'")
            hosts += entry
        }

        val updatedAt = root.optString("updatedAt", "").ifEmpty { null }
        if (updatedAt != null && !isIso8601(updatedAt)) throw HostRegistryException("updatedAt is not ISO-8601")
        return HostRegistry(hosts, updatedAt)
    }

    /** Renders a document that [parse] reads back unchanged. */
    fun render(registry: HostRegistry): String {
        val root = JSONObject()
        root.put("schemaVersion", SCHEMA_VERSION)
        val array = JSONArray()
        for (host in registry.hosts) array.put(renderHost(host))
        root.put("hosts", array)
        registry.updatedAt?.let { root.put("updatedAt", it) }
        // Android's JSONObject escapes '/' as '\/'; the schema and humans both prefer plain slashes.
        return root.toString(2).replace("\\/", "/")
    }

    private fun parseHost(node: JSONObject): HostEntry {
        rejectForbiddenKeys(node, "host")
        val id = node.optString("id", "")
        if (!ID_SLUG.matches(id) && !ID_UUID.matches(id)) throw HostRegistryException("invalid host id")
        val name = node.optString("name", "")
        if (name.isEmpty() || name.length > HostUrlParser.MAX_NAME_LENGTH) {
            throw HostRegistryException("invalid host name for '$id'")
        }
        val kind = node.optString("kind", "")
        val transportType = node.optString("transportType", "")
        val lastUsedAt = node.optString("lastUsedAt", "").ifEmpty { null }
        if (lastUsedAt != null && !isIso8601(lastUsedAt)) throw HostRegistryException("invalid lastUsedAt for '$id'")

        val entry = when {
            kind == "local" && transportType == "local" -> {
                val origin = node.optString("origin", "").ifEmpty { null }
                if (origin != null && !HostUrlParser.isLoopbackOrigin(origin)) {
                    throw HostRegistryException("local host origin must be loopback")
                }
                HostEntry.Local(id, name, origin, lastUsedAt)
            }
            kind == "remote" && transportType == "direct" -> {
                val origin = node.optString("origin", "")
                if (HostUrlParser.canonicalOrigin(origin) == null) {
                    throw HostRegistryException("direct host origin is not a bare http(s) origin")
                }
                HostEntry.Direct(id, name, origin, lastUsedAt)
            }
            else -> throw HostRegistryException("unsupported host kind '$kind'/'$transportType'")
        }

        val allowed = when (entry) {
            is HostEntry.Local -> LOCAL_KEYS
            is HostEntry.Direct -> DIRECT_KEYS
        }
        for (key in node.keys()) {
            if (key !in allowed) throw HostRegistryException("unknown host field '$key'")
        }
        return entry
    }

    private fun renderHost(host: HostEntry): JSONObject = when (host) {
        is HostEntry.Local -> JSONObject().apply {
            put("id", host.id)
            put("name", host.name)
            put("kind", "local")
            put("transportType", "local")
            host.origin?.let { put("origin", it) }
            host.lastUsedAt?.let { put("lastUsedAt", it) }
        }
        is HostEntry.Direct -> JSONObject().apply {
            put("id", host.id)
            put("name", host.name)
            put("kind", "remote")
            put("transportType", "direct")
            put("origin", host.origin)
            host.lastUsedAt?.let { put("lastUsedAt", it) }
        }
    }

    private fun rejectForbiddenKeys(node: JSONObject, path: String) {
        for (key in node.keys()) {
            if (FORBIDDEN_KEY.containsMatchIn(key)) {
                throw HostRegistryException("forbidden credential-toting field at $path: '$key'")
            }
        }
        for (key in node.keys()) {
            val value = node.opt(key)
            if (value is JSONObject) rejectForbiddenKeys(value, "$path.$key")
        }
    }

    private fun isIso8601(value: String): Boolean = try {
        java.time.Instant.parse(value)
        true
    } catch (_: Exception) {
        false
    }

    private val ROOT_KEYS = setOf("schemaVersion", "hosts", "updatedAt")
    private val LOCAL_KEYS = setOf("id", "name", "kind", "transportType", "origin", "lastUsedAt")
    private val DIRECT_KEYS = setOf("id", "name", "kind", "transportType", "origin", "lastUsedAt")
}
