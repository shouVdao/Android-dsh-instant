package dev.dshinstant.app.bridge

/**
 * Boundary for the WebView capability bridge (task 03).
 *
 * Requests travel as `capability-ipc` frames (schema in
 * `packages/android-protocol/schema/capability-ipc.schema.json`); ids are monotonic
 * integers or UUIDv4 values and every request must be answerable with exactly one
 * response or error frame.
 */
object BridgeContract {
    /** Max serialized frame size both sides enforce. */
    const val MAX_FRAME_BYTES: Int = 1_048_576
}
