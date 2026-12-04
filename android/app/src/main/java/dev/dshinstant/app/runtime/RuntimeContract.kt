package dev.dshinstant.app.runtime

/**
 * Boundary for the bundled Node runtime (task 02).
 *
 * This scaffold deliberately contains no process logic: task 01 only fixes the
 * package layout and the contracts those classes will honour
 * (`packages/android-protocol/schema/host-auth.schema.json` owns the handshake).
 */
object RuntimeContract {
    /** Jsonl frames the host emits before the auth credential is accepted. */
    const val HANDSHAKE_STAGE: String = "starting"
}
