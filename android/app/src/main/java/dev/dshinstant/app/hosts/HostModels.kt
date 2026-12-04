package dev.dshinstant.app.hosts

/**
 * One entry of the persisted host registry.
 *
 * The bidirectional wire format is `hosts.schema.json` (mirrored under
 * `src/test/resources/protocol-schemas`). `Direct` is the only kind task 02 can
 * establish on its own; `Local` is the reserved slot that tasks 04/05 fill with the
 * bundled Node runtime. Neither variant may ever carry credential material: the
 * bearer token and the session cookie belong to the WebView cookie jar (D7).
 */
sealed class HostEntry {
    /** Stable id matching `$defs/hostId`: a UUIDv4 or a lower-case slug. */
    abstract val id: String

    /** User-facing label, 1..64 characters. */
    abstract val name: String

    /** Last successful switch, ISO-8601; null when the host was never used. */
    abstract val lastUsedAt: String?

    /** A host the shell can load right now. */
    data class Direct(
        override val id: String,
        override val name: String,
        /** `scheme://host[:port]` only: no path, query, fragment or userinfo. */
        val origin: String,
        override val lastUsedAt: String? = null,
    ) : HostEntry()

    /** The reserved built-in engine slot; not connectable until tasks 04/05. */
    data class Local(
        override val id: String,
        override val name: String,
        /** Loopback origin assigned by the runtime host, once it exists. */
        val origin: String? = null,
        override val lastUsedAt: String? = null,
    ) : HostEntry()

    /** Whether a WebView can navigate to this entry today. */
    val isReady: Boolean get() = this is Direct

    /** The origin the WebView would load, or null for a not-yet-ready slot. */
    val loadableOrigin: String?
        get() = when (this) {
            is Direct -> origin
            is Local -> null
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
