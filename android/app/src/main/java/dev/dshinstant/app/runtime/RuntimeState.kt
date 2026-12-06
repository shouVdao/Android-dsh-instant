package dev.dshinstant.app.runtime

/**
 * Lifecycle of the bundled host runtime, exactly as task 04 §2.2/§2.4 define it.
 *
 * The state is owned by `DshHostService` (which runs in the `:host` process so a
 * Node crash cannot take the WebView down with it) and mirrored into the UI
 * process by [RuntimeClient.state]. It is transferred as JSON, see
 * [RuntimeStateCodec], because the two processes share no objects.
 */
sealed interface RuntimeState {
    /** No verified runtime tree on disk yet; the loading page must offer no connect action. */
    data object NotInstalled : RuntimeState

    /**
     * An archive is being unpacked.
     * @property phase which step of the install is running.
     * @property progress fraction between 0 and 1 for byte-level extraction steps.
     */
    data class Installing(val phase: InstallPhase, val progress: Float) : RuntimeState

    /** A verified tree is on disk and can be started. */
    data class Installed(val version: String) : RuntimeState

    /** The host process exists; the handshake has not produced `ready` yet. */
    data object Starting : RuntimeState

    /**
     * The host answered `ready` on the private socket.
     * @property host loopback address the runtime bound to.
     * @property port TCP port the runtime is serving the UI on.
     * @property pid OS process id, so the UI can report "unchanged PID" evidence.
     */
    data class Running(val host: String, val port: Int, val pid: Long) : RuntimeState

    /** A graceful stop is in progress. */
    data object Stopping : RuntimeState

    /**
     * The runtime cannot serve. The UI must show the reason plus retry/reset.
     * @property code machine-readable failure, see [FailureCode].
     * @property message short, already-redacted explanation safe to show and log.
     */
    data class Failed(val code: FailureCode, val message: String) : RuntimeState
}

/** Steps an install goes through, in order. */
enum class InstallPhase(val wire: String) {
    /** Copying the APK asset and opening it as a zip archive. */
    VERIFYING_ARCHIVE("verifying-archive"),

    /** Streaming every entry into the staging directory. */
    EXTRACTING("extracting"),

    /** Re-checking the manifest and its key-file checksums. */
    VERIFYING_MANIFEST("verifying-manifest"),

    /** Atomically swapping the verified tree into `runtime/current`. */
    COMMITTING("committing"),

    /** Removing the old generation and staging leftovers. */
    CLEANING("cleaning"),
    ;

    companion object {
        /** Map a persisted/wire value back to a phase, or `null` when unknown. */
        fun fromWire(value: String?): InstallPhase? = entries.firstOrNull { it.wire == value }
    }
}

/** Failure causes the loading page and the log ring use to describe a broken start. */
enum class FailureCode(val wire: String) {
    /** The packaged archive is missing, corrupt, or does not match this ABI. */
    ARCHIVE_INVALID("archive-invalid"),

    /** Extraction or the commit into `runtime/current` failed. */
    INSTALL_FAILED("install-failed"),

    /** No Node binary in the native library directory for this ABI. */
    NODE_MISSING("node-missing"),

    /** The private socket could not be created or accepted a connection. */
    IPC_FAILED("ipc-failed"),

    /** The host process exited before sending `ready`. */
    PROCESS_EXITED("process-exited"),

    /** The host started but never reported readiness inside the budget. */
    HANDSHAKE_TIMEOUT("handshake-timeout"),

    /** The host sent a `fatal` frame. */
    HANDSHAKE_FAILED("handshake-failed"),

    /** The bundled Android profile could not be initialized or recovered (task 06). */
    PROFILE_INIT_FAILED("profile-init-failed"),

    /** The service could not be started, for example because notifications are disabled and the platform refused the foreground promotion. */
    SERVICE_UNAVAILABLE("service-unavailable"),
    ;

    companion object {
        /** Map a wire value back to a code, or `null` when unknown. */
        fun fromWire(value: String?): FailureCode? = entries.firstOrNull { it.wire == value }
    }
}
