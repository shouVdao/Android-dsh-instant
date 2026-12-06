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
 * The reader is deliberately strict: a single unknown field, credential-looking key,
 * duplicate `127.0.1.x` loopback address, or non-canonical origin rejects the *whole*
 * document. That keeps `hosts.json` a faithful projection of `hosts.schema.json`.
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
    private val LOOPBACK_TUNNEL_IP = Regex("^127\\.0\\.1\\.([1-9]|[1-9][0-9]|1[0-9][0-9]|2[0-4][0-9]|25[0-4])$")
    private val HOSTNAME_OR_IP = Regex(
        "^(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*|\\[[0-9a-fA-F:.]+\\])$",
    )
    private val SSH_USER = Regex("^[a-z_][a-z0-9_-]{0,31}$")
    private val IDENTITY_REF = Regex("^[a-z0-9][a-z0-9._-]{0,63}$")
    private val CUSTOM_TRANSPORT_TYPE = Regex("^[a-z][a-z0-9-]{1,31}$")
    private val REMOTE_ORIGIN_PATTERN = Regex(
        "^https?://(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*|\\[[0-9a-fA-F:.]+\\])(?::(?:[1-9][0-9]{0,4}))?$",
    )

    /** Returns true if [value] is inside the dedicated `127.0.1.1`..`127.0.1.254` tunnel range. */
    fun isTunnelLoopbackIp(value: String): Boolean = LOOPBACK_TUNNEL_IP.matches(value)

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
        val loopbackIps = HashSet<String>()
        for (index in 0 until array.length()) {
            val entry = parseHost(array.optJSONObject(index) ?: throw HostRegistryException("host #$index is not an object"))
            if (!ids.add(entry.id)) throw HostRegistryException("duplicate host id '${entry.id}'")
            val loopback = when (entry) {
                is HostEntry.SshTunnel -> entry.loopbackIp
                is HostEntry.Custom -> entry.loopbackIp
                else -> null
            }
            if (loopback != null && !loopbackIps.add(loopback)) {
                throw HostRegistryException("duplicate loopbackIp '$loopback'")
            }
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
            kind == "remote" && transportType == "ssh-tunnel" -> {
                val loopbackIp = node.optString("loopbackIp", "")
                if (!isTunnelLoopbackIp(loopbackIp)) {
                    throw HostRegistryException("ssh-tunnel loopbackIp must be inside 127.0.1.1..127.0.1.254")
                }
                val remoteOrigin = node.optString("remoteOrigin", "")
                if (remoteOrigin.length > HostUrlParser.MAX_ORIGIN_LENGTH || !REMOTE_ORIGIN_PATTERN.matches(remoteOrigin)) {
                    throw HostRegistryException("ssh-tunnel remoteOrigin is not a bare http(s) origin")
                }
                val transportObj = node.optJSONObject("transport")
                    ?: throw HostRegistryException("ssh-tunnel host requires transport object")
                val transport = parseSshTransport(transportObj)
                HostEntry.SshTunnel(id, name, loopbackIp, remoteOrigin, transport, lastUsedAt)
            }
            kind == "remote" && CUSTOM_TRANSPORT_TYPE.matches(transportType) && transportType !in RESERVED_TRANSPORTS -> {
                val origin = node.optString("origin", "").ifEmpty { null }
                if (origin != null && (origin.length > HostUrlParser.MAX_ORIGIN_LENGTH || !REMOTE_ORIGIN_PATTERN.matches(origin))) {
                    throw HostRegistryException("custom host origin is invalid")
                }
                val loopbackIp = node.optString("loopbackIp", "").ifEmpty { null }
                if (loopbackIp != null && !isTunnelLoopbackIp(loopbackIp)) {
                    throw HostRegistryException("custom host loopbackIp must be inside 127.0.1.1..127.0.1.254")
                }
                val transportObj = node.optJSONObject("transport")
                    ?: throw HostRegistryException("custom host requires transport object")
                val transport = parseCustomTransport(transportObj)
                HostEntry.Custom(id, name, transportType, origin, loopbackIp, transport, lastUsedAt)
            }
            else -> throw HostRegistryException("unsupported host kind '$kind'/'$transportType'")
        }

        val allowed = when (entry) {
            is HostEntry.Local -> LOCAL_KEYS
            is HostEntry.Direct -> DIRECT_KEYS
            is HostEntry.SshTunnel -> SSH_TUNNEL_KEYS
            is HostEntry.Custom -> CUSTOM_KEYS
        }
        for (key in node.keys()) {
            if (key !in allowed) throw HostRegistryException("unknown host field '$key'")
        }
        return entry
    }

    private fun parseSshTransport(node: JSONObject): SshTransportConfig {
        for (key in node.keys()) {
            if (key !in SSH_TRANSPORT_KEYS) throw HostRegistryException("unknown ssh transport field '$key'")
        }
        val sshHost = node.optString("sshHost", "")
        if (sshHost.isEmpty() || sshHost.length > 255 || !HOSTNAME_OR_IP.matches(sshHost)) {
            throw HostRegistryException("invalid sshHost")
        }
        val sshPort = node.optInt("sshPort", -1)
        if (sshPort !in 1..65535) throw HostRegistryException("invalid sshPort")
        val sshUser = node.optString("sshUser", "")
        if (!SSH_USER.matches(sshUser)) throw HostRegistryException("invalid sshUser")
        val remotePort = node.optInt("remotePort", -1)
        if (remotePort !in 1024..65535) throw HostRegistryException("invalid remotePort")
        val identityRef = node.optString("identityRef", "").ifEmpty { null }
        if (identityRef != null && !IDENTITY_REF.matches(identityRef)) {
            throw HostRegistryException("invalid identityRef")
        }
        val localPort = if (node.has("localPort") && !node.isNull("localPort")) {
            val value = node.optInt("localPort", -1)
            if (value !in 1024..65535) throw HostRegistryException("invalid localPort")
            value
        } else {
            null
        }
        return SshTransportConfig(
            sshHost = sshHost,
            sshPort = sshPort,
            sshUser = sshUser,
            remotePort = remotePort,
            identityRef = identityRef,
            localPort = localPort,
        )
    }

    private fun parseCustomTransport(node: JSONObject): Map<String, Any?> {
        if (node.length() < 1 || node.length() > 32) {
            throw HostRegistryException("custom transport must contain 1..32 properties")
        }
        val result = LinkedHashMap<String, Any?>(node.length())
        for (key in node.keys()) {
            val value = node.opt(key)
            if (value == null || value === JSONObject.NULL) {
                result[key] = null
            } else if (value is String || value is Number || value is Boolean) {
                result[key] = value
            } else {
                throw HostRegistryException("custom transport field '$key' must be a JSON primitive")
            }
        }
        return result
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
        is HostEntry.SshTunnel -> JSONObject().apply {
            put("id", host.id)
            put("name", host.name)
            put("kind", "remote")
            put("transportType", "ssh-tunnel")
            put("loopbackIp", host.loopbackIp)
            put("remoteOrigin", host.remoteOrigin)
            host.lastUsedAt?.let { put("lastUsedAt", it) }
            put(
                "transport",
                JSONObject().apply {
                    put("sshHost", host.transport.sshHost)
                    put("sshPort", host.transport.sshPort)
                    put("sshUser", host.transport.sshUser)
                    host.transport.identityRef?.let { put("identityRef", it) }
                    put("remotePort", host.transport.remotePort)
                    host.transport.localPort?.let { put("localPort", it) }
                },
            )
        }
        is HostEntry.Custom -> JSONObject().apply {
            put("id", host.id)
            put("name", host.name)
            put("kind", "remote")
            put("transportType", host.transportType)
            host.origin?.let { put("origin", it) }
            host.loopbackIp?.let { put("loopbackIp", it) }
            host.lastUsedAt?.let { put("lastUsedAt", it) }
            put(
                "transport",
                JSONObject().apply {
                    for ((k, v) in host.transport) {
                        put(k, v ?: JSONObject.NULL)
                    }
                },
            )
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

    private val RESERVED_TRANSPORTS = setOf("local", "direct", "ssh-tunnel")
    private val ROOT_KEYS = setOf("schemaVersion", "hosts", "updatedAt")
    private val LOCAL_KEYS = setOf("id", "name", "kind", "transportType", "origin", "lastUsedAt")
    private val DIRECT_KEYS = setOf("id", "name", "kind", "transportType", "origin", "lastUsedAt")
    private val SSH_TUNNEL_KEYS = setOf("id", "name", "kind", "transportType", "loopbackIp", "remoteOrigin", "lastUsedAt", "transport")
    private val SSH_TRANSPORT_KEYS = setOf("sshHost", "sshPort", "sshUser", "identityRef", "remotePort", "localPort")
    private val CUSTOM_KEYS = setOf("id", "name", "kind", "transportType", "origin", "loopbackIp", "lastUsedAt", "transport")
}
