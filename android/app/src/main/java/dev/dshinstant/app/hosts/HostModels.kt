package dev.dshinstant.app.hosts

/**
 * Non-secret SSH tunnel parameters persisted inside `hosts.json`.
 *
 * Private key material is NEVER stored here — `identityRef` is an opaque alias
 * pointing into Android Keystore (`SshKeyStore`). Passwords and passphrases
 * live in memory only.
 */
data class SshTransportConfig(
    val sshHost: String,
    val sshPort: Int,
    val sshUser: String,
    val remotePort: Int,
    val identityRef: String? = null,
    val localPort: Int? = null,
)

/**
 * One entry of the persisted host registry.
 *
 * The bidirectional wire format is `hosts.schema.json` (mirrored under
 * `src/test/resources/protocol-schemas`). None of the four variants may ever
 * carry credential material: bearer tokens, QR fragments, session cookies, and
 * SSH private keys stay out of `hosts.json` (D7).
 */
sealed class HostEntry {
    /** Stable id matching `$defs/hostId`: a UUIDv4 or a lower-case slug. */
    abstract val id: String

    /** User-facing label, 1..64 characters. */
    abstract val name: String

    /** Last successful switch, ISO-8601; null when the host was never used. */
    abstract val lastUsedAt: String?

    /** A direct LAN/HTTPS host the shell can load without starting the local Node host. */
    data class Direct(
        override val id: String,
        override val name: String,
        /** `scheme://host[:port]` only: no path, query, fragment or userinfo. */
        val origin: String,
        override val lastUsedAt: String? = null,
    ) : HostEntry()

    /** The reserved built-in on-device engine slot. */
    data class Local(
        override val id: String,
        override val name: String,
        /** Loopback origin assigned by the runtime host, once it exists. */
        val origin: String? = null,
        override val lastUsedAt: String? = null,
    ) : HostEntry()

    /**
     * An SSH-tunnelled remote host bound to its own dedicated `127.0.1.x`
     * loopback IP so Android WebView isolates Cookies and `localStorage` (S8).
     */
    data class SshTunnel(
        override val id: String,
        override val name: String,
        /** Dedicated `127.0.1.1`..`127.0.1.254` address (never `127.0.0.1`). */
        val loopbackIp: String,
        /** Remote origin reached behind the tunnel (e.g. `http://127.0.0.1:3080`). */
        val remoteOrigin: String,
        val transport: SshTransportConfig,
        override val lastUsedAt: String? = null,
    ) : HostEntry()

    /** Forward-compatible transport contributed by a third-party plugin (relay, webrtc, ...). */
    data class Custom(
        override val id: String,
        override val name: String,
        val transportType: String,
        val origin: String? = null,
        val loopbackIp: String? = null,
        val transport: Map<String, Any?> = emptyMap(),
        override val lastUsedAt: String? = null,
    ) : HostEntry()

    /** Whether a WebView can navigate directly without opening a tunnel first. */
    val isReady: Boolean get() = this is Direct

    /** Whether this host requires the local Node host / transport plugin to open a tunnel. */
    val requiresLocalNode: Boolean get() = this !is Direct

    /** The origin the WebView can load directly without local Node, or null for tunnel/local entries. */
    val loadableOrigin: String?
        get() = when (this) {
            is Direct -> origin
            is Local, is SshTunnel, is Custom -> null
        }
}

/** Parsed user input for the "add direct host" dialog. */
sealed interface HostParseResult {
    /**
     * @property origin the clean origin that may be persisted
     * @property suggestedName default label for the dialog
     * @property oneShotLoginUrl full pasted link (`?token=` / `?login=`) to open once;
     *   it is held in memory only and never reaches the registry
     */
    data class Ok(
        val origin: String,
        val suggestedName: String,
        val oneShotLoginUrl: String? = null,
    ) : HostParseResult

    /** @property reason user-facing explanation; never contains the rejected input. */
    data class Rejected(val reason: String) : HostParseResult
}
