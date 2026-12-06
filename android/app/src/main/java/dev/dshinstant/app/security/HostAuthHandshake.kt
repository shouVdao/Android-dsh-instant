package dev.dshinstant.app.security

import android.net.LocalServerSocket
import android.net.LocalSocket
import android.net.LocalSocketAddress
import android.system.Os
import dev.dshinstant.app.runtime.HostFrame
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.security.SecureRandom
import java.time.Instant
import java.util.Base64

/**
 * Private IPC credential handshake between the Android shell and the local Node host
 * (Task 05 §2.1).
 *
 * Security invariants:
 * - Credentials are 256-bit (32-byte) CSPRNG values encoded as 43-char unpadded base64url.
 * - Credentials travel ONLY over the app-private UID-restricted Unix domain socket
 *   (`0700` dir, `0600` socket file, plus `SO_PEERCRED` UID verification).
 * - Credentials are NEVER passed via argv, environment variables, URLs, logs, or disk files.
 * - Each handshake instance issues at most one credential and wipes its copy on completion,
 *   failure, stop, or restart.
 */
object HostAuthHandshake {
    /** Wire protocol version matching `packages/android-protocol`. */
    const val PROTOCOL_VERSION: Int = 1

    /** 256-bit CSPRNG secret size in bytes. */
    const val CREDENTIAL_BYTES: Int = 32

    /** Exact unpadded base64url character count for [CREDENTIAL_BYTES]. */
    const val CREDENTIAL_LENGTH: Int = 43

    /** Cookie name registered by `@dsh-instant/dsh-android-auth`. */
    const val SESSION_COOKIE_NAME: String = "dsh-android-session"

    /** Required bind address for local loopback mode. */
    const val LOOPBACK_HOST: String = "127.0.0.1"

    /** Handshake expiry window attached to the `auth-credential` frame. */
    const val DEFAULT_CREDENTIAL_TTL_MS: Long = 300_000L

    private val CREDENTIAL_PATTERN = Regex("^[A-Za-z0-9_-]{43}$")
    private val URL_ENCODER = Base64.getUrlEncoder().withoutPadding()
    private val URL_DECODER = Base64.getUrlDecoder()

    /**
     * Generate a 256-bit CSPRNG credential as an unpadded 43-character base64url [CharArray].
     * The raw random byte buffer is zeroed immediately after encoding.
     */
    fun generateCredential(random: SecureRandom = SecureRandom()): CharArray {
        val raw = ByteArray(CREDENTIAL_BYTES)
        try {
            random.nextBytes(raw)
            return URL_ENCODER.encodeToString(raw).toCharArray()
        } finally {
            raw.fill(0)
        }
    }

    /**
     * Validate that [value] is a canonical 43-character unpadded base64url encoding of 32 bytes.
     */
    fun isValidCredential(value: CharSequence?): Boolean {
        if (value == null || value.length != CREDENTIAL_LENGTH) return false
        val text = value.toString()
        if (!CREDENTIAL_PATTERN.matches(text)) return false
        return try {
            val decoded = URL_DECODER.decode(text)
            try {
                decoded.size == CREDENTIAL_BYTES && URL_ENCODER.encodeToString(decoded) == text
            } finally {
                decoded.fill(0)
            }
        } catch (_: IllegalArgumentException) {
            false
        }
    }

    /** Overwrite a credential character buffer in place. */
    fun wipe(chars: CharArray?) {
        chars?.fill('\u0000')
    }

    /** Overwrite a byte buffer in place. */
    fun wipe(bytes: ByteArray?) {
        bytes?.fill(0)
    }

    /**
     * Encode the shell -> host `auth-credential` JSON frame.
     * Callers must write this only to the private UID-restricted IPC socket and never log it.
     */
    fun encodeAuthCredentialFrame(
        credential: CharArray,
        nowMillis: Long = System.currentTimeMillis(),
        ttlMillis: Long = DEFAULT_CREDENTIAL_TTL_MS,
    ): String {
        val secret = String(credential)
        require(isValidCredential(secret)) { "invalid android auth credential" }
        val expiresAt = Instant.ofEpochMilli(nowMillis + ttlMillis).toString()
        return JSONObject()
            .put("type", "auth-credential")
            .put("protocolVersion", PROTOCOL_VERSION)
            .put("credential", secret)
            .put("expiresAt", expiresAt)
            .put("singleUse", true)
            .toString()
    }

    /**
     * Settled loopback session produced by [StateMachine.onReady].
     * Call [wipe] as soon as the credential is no longer needed in memory.
     */
    class ReadySession(
        val host: String,
        val port: Int,
        val pid: Long,
        credential: CharArray,
    ) {
        private val secret: CharArray = credential.copyOf()

        @Volatile
        private var wiped: Boolean = false

        /** True after [wipe] has erased the credential bytes. */
        val isWiped: Boolean
            get() = wiped

        /** Copy of the active credential, or null if already wiped. */
        @Synchronized
        fun copyCredential(): CharArray? = if (wiped) null else secret.copyOf()

        /** Erase the credential in memory immediately. */
        @Synchronized
        fun wipe() {
            if (wiped) return
            wiped = true
            secret.fill('\u0000')
        }
    }

    /**
     * Pure-JVM single-use handshake state machine for one host boot.
     *
     * Transitions:
     * `AWAITING_STARTING` -> [onStarting] -> `CREDENTIAL_SENT` -> [onReady] -> `READY` -> [clear] -> `CLOSED`.
     */
    class StateMachine(
        private val random: SecureRandom = SecureRandom(),
        private val clock: () -> Long = { System.currentTimeMillis() },
    ) {
        enum class Phase {
            AWAITING_STARTING,
            CREDENTIAL_SENT,
            READY,
            CLOSED,
        }

        private var phase: Phase = Phase.AWAITING_STARTING
        private var activeCredential: CharArray? = null
        private var hostPid: Long = -1L

        val currentPhase: Phase
            @Synchronized get() = phase

        /**
         * Handle the host's `starting` frame and produce the single-use `auth-credential` JSON line.
         * @throws IllegalStateException on duplicate `starting` or invalid protocol/PID.
         */
        @Synchronized
        internal fun onStarting(frame: HostFrame.Starting): String {
            check(phase == Phase.AWAITING_STARTING) { "unexpected starting frame in phase $phase" }
            check(frame.protocolVersion == PROTOCOL_VERSION) {
                "host speaks protocol ${frame.protocolVersion}, expected $PROTOCOL_VERSION"
            }
            check(frame.pid > 0L) { "host starting frame carried invalid pid ${frame.pid}" }

            val credential = generateCredential(random)
            activeCredential = credential
            hostPid = frame.pid
            phase = Phase.CREDENTIAL_SENT
            return encodeAuthCredentialFrame(credential, nowMillis = clock())
        }

        /**
         * Handle the host's `ready` frame, verifying that credential exchange already happened
         * and that the host bound strictly to `127.0.0.1` on an unprivileged port.
         */
        @Synchronized
        internal fun onReady(frame: HostFrame.Ready): ReadySession {
            check(phase == Phase.CREDENTIAL_SENT) { "unexpected ready frame in phase $phase" }
            check(frame.host == LOOPBACK_HOST) { "host bound non-loopback address ${frame.host}" }
            check(frame.port in 1024..65535) { "host bound invalid port ${frame.port}" }
            val credential = checkNotNull(activeCredential) { "missing active credential" }
            val pid = frame.pid ?: hostPid
            phase = Phase.READY
            return ReadySession(frame.host, frame.port, pid, credential)
        }

        /**
         * Returns the active credential solely for dynamic registration in `LogRedactor`.
         */
        @Synchronized
        fun credentialCopyForRedaction(): String? = activeCredential?.let { String(it) }

        /** Erase all in-memory credential material and close this handshake instance permanently. */
        @Synchronized
        fun clear() {
            wipe(activeCredential)
            activeCredential = null
            phase = Phase.CLOSED
        }
    }

    /**
     * Owned filesystem `AF_UNIX` server socket with `0700` parent directory and `0600` socket file
     * permissions so no other Android app UID can even `connect()`.
     */
    class PrivateUnixServer(
        val socketFile: File,
        private val boundSocket: LocalSocket,
        val server: LocalServerSocket,
    ) : AutoCloseable {
        /** Accept one connection and verify its `SO_PEERCRED` UID matches [expectedUid]. */
        @Throws(IOException::class)
        fun acceptVerified(expectedUid: Int): LocalSocket {
            val client = server.accept()
            val peer = try {
                client.peerCredentials
            } catch (_: IOException) {
                null
            }
            if (peer == null || peer.uid != expectedUid) {
                try {
                    client.close()
                } catch (_: IOException) {
                    // Best effort cleanup on rejected peer.
                }
                throw SecurityException("rejected private IPC connection from uid ${peer?.uid ?: "unknown"}")
            }
            return client
        }

        override fun close() {
            try {
                server.close()
            } catch (_: IOException) {
                // Ignore already-closed server.
            }
            try {
                boundSocket.close()
            } catch (_: IOException) {
                // Ignore already-closed backing socket.
            }
            socketFile.delete()
        }
    }

    /**
     * Bind a private filesystem Unix domain socket inside [ipcDir] with mode `0700` on the
     * directory and `0600` on the socket file itself.
     *
     * The directory is hardened to `0700` *before* binding so there is no TOCTOU window where
     * another UID could traverse the directory before `chmod 0600` completes.
     */
    @Throws(IOException::class)
    fun bindPrivateUnixSocket(ipcDir: File, socketFileName: String = "host.sock"): PrivateUnixServer {
        if (!ipcDir.exists() && !ipcDir.mkdirs()) {
            throw IOException("cannot create private IPC directory ${ipcDir.absolutePath}")
        }
        try {
            Os.chmod(ipcDir.absolutePath, 0x1c0) // 0700
        } catch (exception: Exception) {
            throw IOException("cannot chmod 0700 on ${ipcDir.absolutePath}: ${exception.message}", exception)
        }

        val socketFile = File(ipcDir, socketFileName)
        if (socketFile.exists() && !socketFile.delete()) {
            throw IOException("cannot remove stale socket ${socketFile.absolutePath}")
        }
        val addressBytes = socketFile.absolutePath.toByteArray(Charsets.UTF_8)
        if (addressBytes.size >= 104) {
            throw IOException("unix socket path too long (${addressBytes.size} bytes)")
        }

        val bound = LocalSocket(LocalSocket.SOCKET_STREAM)
        try {
            bound.bind(LocalSocketAddress(socketFile.absolutePath, LocalSocketAddress.Namespace.FILESYSTEM))
            try {
                Os.chmod(socketFile.absolutePath, 0x180) // 0600
            } catch (exception: Exception) {
                throw IOException("cannot chmod 0600 on ${socketFile.absolutePath}: ${exception.message}", exception)
            }
            val server = LocalServerSocket(bound.fileDescriptor)
            return PrivateUnixServer(socketFile, bound, server)
        } catch (exception: Exception) {
            try {
                bound.close()
            } catch (_: IOException) {
                // Ignore cleanup failure.
            }
            socketFile.delete()
            if (exception is IOException) throw exception
            throw IOException("cannot bind private unix socket: ${exception.message}", exception)
        }
    }
}
