package dev.dshinstant.app.runtime

/**
 * Boundary between the UI process and [DshHostService] (task 04 §2.3–§2.4).
 *
 * The two run in different processes, so the contract is a `Messenger` protocol
 * of small JSON payloads — never a shared object, never a file the UI process
 * could race on. The handshake frames the host itself emits are defined by
 * `packages/android-protocol/schema/host-auth.schema.json` and parsed by
 * [HostFrameCodec].
 */
object RuntimeContract {
    /** Jsonl frames the host emits before the auth credential is accepted. */
    const val HANDSHAKE_STAGE: String = "starting"

    /** Process-local intent actions the service understands. */
    const val ACTION_START: String = "dev.dshinstant.app.runtime.action.START"
    const val ACTION_STOP: String = "dev.dshinstant.app.runtime.action.STOP"
    const val ACTION_RESET: String = "dev.dshinstant.app.runtime.action.RESET"

    /** Notification channel and id of the foreground service. */
    const val NOTIFICATION_CHANNEL: String = "dsh_host"
    const val NOTIFICATION_ID: Int = 0x1008

    /** Client → service. */
    const val MSG_CONNECT: Int = 1
    const val MSG_DISCONNECT: Int = 2
    const val MSG_START: Int = 3
    const val MSG_STOP: Int = 4
    const val MSG_RESET: Int = 5
    const val MSG_LOGS: Int = 6

    /** Service → client. */
    const val MSG_STATE: Int = 101
    const val MSG_LOG_TAIL: Int = 102
    const val MSG_LOGIN_URL: Int = 103

    /** Key of the state payload inside a [MSG_STATE] bundle. */
    const val EXTRA_STATE: String = "state"

    /** Key of the log payload inside a [MSG_LOG_TAIL] bundle. */
    const val EXTRA_LOGS: String = "logs"

    /** Key of the one-shot sign-in URL inside a [MSG_LOGIN_URL] bundle. */
    const val EXTRA_LOGIN_URL: String = "loginUrl"
}
