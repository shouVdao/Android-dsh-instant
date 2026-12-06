package dev.dshinstant.app.runtime

import java.io.File

/**
 * Every path task 04 §2.1 owns, resolved once from the app's private files
 * directory so unit tests can point them at a temp directory.
 *
 * @property filesDir `context.getFilesDir()` in production, a JUnit temp folder in tests.
 */
internal class RuntimePaths(val filesDir: File) {
    /** `filesDir/runtime` — atomic-swap root for the packaged host. */
    val root: File = File(filesDir, "runtime")

    /** `filesDir/runtime/current` — read-only tree that is served. */
    val current: File = File(root, "current")

    /** `filesDir/runtime/previous` — the generation replaced by the last successful swap. */
    val previous: File = File(root, "previous")

    /** `filesDir/runtime/staging` — extraction target, never served. */
    val staging: File = File(root, "staging")

    /** `filesDir/runtime/runtime.version` — version marker of [current], for the no-reinstall fast path. */
    val versionMarker: File = File(root, "runtime.version")

    /** `filesDir/runtime-env` — the only writable state of the bundled runtime. */
    val env: File = File(filesDir, "runtime-env")

    /** `filesDir/runtime-env/bin` — tool wrappers (`node`, `bash`, `rg`, …) linked from `nativeLibraryDir`. */
    val envBin: File = File(env, "bin")

    /** `filesDir/runtime-env/tmp` — `TMPDIR` for the host process. */
    val envTmp: File = File(env, "tmp")

    /** `filesDir/runtime-env/ipc` — private socket-name and handoff files, `0700`. */
    val envIpc: File = File(env, "ipc")

    /** `filesDir/dsh-home` — user data. Never deleted or replaced by an install. */
    val home: File = File(filesDir, "dsh-home")

    /** PID of the running host process, so a stale PID is never signalled. */
    val hostPid: File = File(env, "host.pid")

    /** Private `0600` filesystem `AF_UNIX` socket inside `0700` [envIpc] shared with `host-bootstrap.mjs`. */
    val hostSocketFile: File = File(envIpc, "host.sock")

    /**
     * `filesDir/capability-ipc` — unauthenticated same-UID capability channel (task 08).
     * The server lives in the UI process; the Node host only connects to it.
     */
    val capabilityIpc: File = File(filesDir, "capability-ipc")

    /** `0600` `AF_UNIX` socket of the capability channel, exported to Node as `DSH_ANDROID_CAPABILITY_SOCKET`. */
    val capabilitySocketFile: File = File(capabilityIpc, "capability.sock")

    /** Create every directory the installer and the host process need, with the tightest modes. */
    fun prepareDirectories() {
        root.mkdirs()
        env.mkdirs()
        envBin.mkdirs()
        envTmp.mkdirs()
        envIpc.mkdirs()
        home.mkdirs()
    }
}
