package dev.dshinstant.app.security

/**
 * Boundary for credential handling (task 02).
 *
 * Decision D7 in docs/architecture.md: the runtime prints one short-lived credential
 * on its own stdout; the shell keeps it in memory, hands it to the WebView exactly
 * once, and never writes it to args, environment files or the WebView URL.
 */
object IpcCredentialContract {
    /** Base64url length of a 32-byte credential. */
    const val CREDENTIAL_LENGTH: Int = 43
}
