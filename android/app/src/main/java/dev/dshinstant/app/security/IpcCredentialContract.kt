package dev.dshinstant.app.security

/**
 * Shared constants for the private IPC credential handshake (Task 02 / Task 05).
 *
 * Decision D7 in `docs/architecture-direction.md`: the shell generates a 256-bit CSPRNG
 * credential, sends it once to the host over the private UID-restricted Unix domain socket,
 * injects it into WebView as an `HttpOnly; SameSite=Strict` cookie, and never exposes it in
 * argv, environment variables, URLs, logs, or files.
 */
object IpcCredentialContract {
    /** Base64url length of a 32-byte credential. */
    const val CREDENTIAL_LENGTH: Int = HostAuthHandshake.CREDENTIAL_LENGTH

    /** Cookie name shared with `@dsh-instant/dsh-android-auth`. */
    const val SESSION_COOKIE_NAME: String = HostAuthHandshake.SESSION_COOKIE_NAME
}
