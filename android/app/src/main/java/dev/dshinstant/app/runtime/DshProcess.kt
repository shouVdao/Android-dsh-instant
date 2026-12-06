package dev.dshinstant.app.runtime

import org.json.JSONObject
import java.io.BufferedReader
import java.io.File
import java.io.IOException
import java.io.InputStreamReader
import java.util.concurrent.TimeUnit

/**
 * Spawns, observes and stops the packaged Node host (task 04 §2.3).
 *
 * The process contract is fixed here on purpose: a clean environment (nothing
 * inherited from the shell process, so no credentials leak in), a fixed working
 * directory inside `runtime/current`, `DSH_HOME` inside app-private files, and
 * `PATH` pointing at `runtime-env/bin`, where the only executables are symlinks
 * to the libraries shipped in the APK's `lib/<abi>/` directory. That last detail
 * is what makes `bash`, `rg` and `busybox` runnable at all on Android 10+, where
 * executing files from the app data directory is forbidden (W^X).
 */
internal class DshProcess(
    private val paths: RuntimePaths,
    private val nativeLibraryDir: File,
    private val logs: LogRedactor,
) {
    /**
     * Everything needed to start the host, separated so tests can assert on it
     * without spawning a real process.
     * @property command full argv, first element absolute.
     * @property environment the complete child environment.
     * @property workingDirectory fixed cwd of the host.
     */
    data class Spec(val command: List<String>, val environment: Map<String, String>, val workingDirectory: File)

    /** Executables published into `runtime-env/bin`; busybox applets are linked on top of these. */
    private val toolLinks: Map<String, String> = mapOf(
        "libdsh_node.so" to "node",
        "libdsh_bash.so" to "bash",
        "libdsh_rg.so" to "rg",
        "libdsh_busybox.so" to "busybox",
        "libdsh_landlock_run.so" to "landlock-run",
        "libdsh_test_addon.so" to "test-addon.so",
    )

    /** Busybox applets the upstream shell tools call by bare name. */
    private val busyboxApplets: List<String> = listOf(
        "sh", "tar", "grep", "sed", "awk", "find", "xargs", "ls", "cat", "mkdir", "rm", "cp", "mv",
        "chmod", "touch", "head", "tail", "wc", "sort", "uniq", "cut", "tr", "diff", "stat", "df",
        "du", "env", "sleep", "date", "sha256sum", "md5sum", "gzip", "unzip", "which", "mktemp",
        "dirname", "basename", "realpath", "seq", "od", "timeout", "printf", "expr", "id", "uname",
        "pwd", "echo", "test", "true", "false", "kill", "ps",
    )

    /** Build the argument vector and environment for a cold start. */
    fun spec(profileName: String = AndroidProfile.PROFILE_NAME): Spec {
        val normalizedProfile = AndroidProfile.normalizeProfileName(profileName)
        val heapMb = if (normalizedProfile == AndroidProfile.CLIENT_PROFILE_NAME) {
            CLIENT_MAX_OLD_SPACE_MB
        } else {
            MAX_OLD_SPACE_MB
        }
        val current = paths.current
        val bootstrap = File(current, "android/host-bootstrap.mjs")
        val preload = File(current, "android/preload.mjs")
        val command = listOf(
            File(paths.envBin, "node").absolutePath,
            "--expose-internals",
            "--max-old-space-size=$heapMb",
            "--import",
            preload.absolutePath,
            bootstrap.absolutePath,
            "--socket",
            paths.hostSocketFile.absolutePath,
            "--socket-kind",
            "filesystem",
            "--profile",
            normalizedProfile,
            "--host",
            "127.0.0.1",
            "--port",
            "0",
            "--deadline-ms",
            READY_DEADLINE_MS.toString(),
        )
        return Spec(command, environment(), current)
    }

    /**
     * Start the host and stream both pipes into [logs].
     *
     * The PID is not written here: `Process.pid()` is not usable on the Android
     * runtime, and the host already announces its own PID in the `starting`
     * frame, so [recordPid] stores that value once the frame arrives.
     * @param spec the argv/environment to use.
     * @returns the live process.
     * @throws IOException when Node cannot be executed; the caller maps it to a `FailureCode`.
     */
    fun launch(spec: Spec): Process {
        val process = ProcessBuilder(spec.command)
            .directory(spec.workingDirectory)
            .redirectErrorStream(false)
            .apply {
                environment().clear()
                environment().putAll(spec.environment)
            }
            .start()
        pump(process.inputStream, "out")
        pump(process.errorStream, "err")
        return process
    }

    /** PID recorded by the last successful launch, re-validated by [ProcessJanitor] before use. */
    fun readPid(): Int? = try {
        if (!paths.hostPid.isFile) null else JSONObject(paths.hostPid.readText()).optInt("pid", -1).takeIf { it > 0 }
    } catch (_: Exception) {
        null
    }

    /** Remove the PID file, for example after a stop that confirmed the process is gone. */
    fun clearPid() {
        paths.hostPid.delete()
    }

    /**
     * Escalate from the already-sent `shutdown` frame to signals.
     *
     * `destroy()` is SIGTERM; if the process ignores it for [graceMillis], the
     * whole tree is SIGKILLed so a `libdsh_node` cannot survive the service.
     * The announced PID is only signalled after `/proc/<pid>/cmdline` proves it is
     * this app's host bootstrap, so a recycled PID can never be killed (task 04 §2.3).
     * @param process the live host.
     * @param pid the PID the host announced, when it is known; without it only
     * the direct child is signalled, which is why the bootstrap announces early.
     * @param graceMillis how long SIGTERM may take.
     * @returns true when the process exited without SIGKILL.
     */
    fun terminate(process: Process, pid: Int?, graceMillis: Long): Boolean {
        val treePid = pid?.takeIf { ProcessJanitor.isHostBootstrap(it, paths.current) }
        process.destroy()
        val exited = awaitExit(process, graceMillis)
        // Enumerate while the parent may still exist: /proc children are found by ppid.
        treePid?.let { ProcessJanitor.killTree(it) }
        if (!exited) {
            process.destroyForcibly()
            awaitExit(process, KILL_WAIT_MS)
        }
        clearPid()
        return exited
    }

    /**
     * Wait for the process to exit. The exit itself is logged once by the service's
     * monitor loop, so a stop that waits here and a loop that notices the same exit
     * do not print it twice.
     */
    fun awaitExit(process: Process, millis: Long): Boolean = try {
        process.waitFor(millis, TimeUnit.MILLISECONDS)
    } catch (_: InterruptedException) {
        Thread.currentThread().interrupt()
        !process.isAlive()
    }

    /** Whether the recorded PID really is this app's host bootstrap. */
    fun runningPid(): Int? = readPid()?.takeIf { ProcessJanitor.isHostBootstrap(it, paths.current) }

    /** Refresh `runtime-env/bin` so every shell tool points at this install's libraries. */
    fun linkTools() {
        paths.envBin.mkdirs()
        paths.envBin.listFiles()?.forEach { stale -> stale.delete() }
        for ((library, name) in toolLinks) {
            val target = File(nativeLibraryDir, library)
            if (target.exists()) symlink(target, File(paths.envBin, name))
        }
        val busybox = File(nativeLibraryDir, "libdsh_busybox.so")
        if (busybox.exists()) {
            for (applet in busyboxApplets) {
                val link = File(paths.envBin, applet)
                if (!link.exists()) symlink(busybox, link)
            }
        }
    }

    /** The environment the host runs with: nothing secret, nothing inherited that could redirect it. */
    private fun environment(): Map<String, String> {
        val environment = LinkedHashMap<String, String>()
        val androidRoots = listOf(
            "ANDROID_ROOT", "ANDROID_DATA", "ANDROID_ART_ROOT", "ANDROID_I18N_ROOT",
            "ANDROID_TZDATA_ROOT", "ANDROID_RUNTIME_ROOT", "BOOTCLASSPATH",
        )
        for (name in androidRoots) {
            System.getenv(name)?.let { environment[name] = it }
        }
        environment["PATH"] = listOf(paths.envBin.absolutePath, "/system/bin", "/system/xbin").joinToString(":")
        environment["HOME"] = paths.home.absolutePath
        environment["DSH_HOME"] = paths.home.absolutePath
        environment["TMPDIR"] = paths.envTmp.absolutePath
        environment["TMP"] = paths.envTmp.absolutePath
        environment["LANG"] = "C.UTF-8"
        environment["LC_ALL"] = "C.UTF-8"
        environment["NO_COLOR"] = "1"
        environment["FORCE_COLOR"] = "0"
        environment["TERM"] = "dumb"
        environment["DSH_NATIVE_LIB_DIR"] = nativeLibraryDir.absolutePath
        environment["DSH_RUNTIME_DIR"] = paths.current.absolutePath
        // The packaged Node binary, so `host-bootstrap.mjs` can hand the bundled pnpm
        // executor to the profile as a `packageManager` fact (Plugin Manager).
        environment["DSH_NODE_BIN"] = File(paths.envBin, "node").absolutePath
        // Task 08: same-UID capability channel owned by the UI process. The host only connects.
        environment["DSH_ANDROID_CAPABILITY_SOCKET"] = paths.capabilitySocketFile.absolutePath
        environment["LD_LIBRARY_PATH"] = nativeLibraryDir.absolutePath
        environment["DSH_LOG_RING"] = "android"
        return environment
    }

    /** Persist the PID with its start time, so a stale file is recognisable. */
    private fun writePid(pid: Int) {
        val payload = JSONObject()
            .put("pid", pid)
            .put("startedAt", System.currentTimeMillis())
            .toString()
        paths.hostPid.writeText(payload + "\n")
    }

    /** Persist the PID the host announced, so a crash between frames still leaves a trail. */
    fun recordPid(pid: Int) {
        if (pid <= 0) return
        writePid(pid)
    }

    /** Read one pipe on a daemon thread until the process closes it. */
    private fun pump(stream: java.io.InputStream, tag: String) {
        val thread = Thread({
            try {
                BufferedReader(InputStreamReader(stream, Charsets.UTF_8)).use { reader ->
                    while (true) {
                        val line = reader.readLine() ?: break
                        logs.append("[$tag] $line")
                    }
                }
            } catch (_: IOException) {
                // The pipe closed because the process died; exit code is logged by awaitExit.
            }
        }, "dsh-host-$tag")
        thread.isDaemon = true
        thread.start()
    }

    /** Create a symlink, replacing an existing one; a failure is logged, not fatal. */
    private fun symlink(target: File, link: File) {
        link.delete()
        try {
            java.nio.file.Files.createSymbolicLink(link.toPath(), target.toPath())
        } catch (exception: IOException) {
            logs.append("[install] cannot link ${link.name} -> ${target.name}: ${exception.message}")
        }
    }

    private companion object {
        /** Heap cap for the full `android` host. */
        const val MAX_OLD_SPACE_MB = 320

        /** Smaller heap cap for the lean `android-client` remote/tunnel profile (Task 09 §2.4). */
        const val CLIENT_MAX_OLD_SPACE_MB = 160

        /** How long a cold start may take before the shell declares the handshake failed. */
        const val READY_DEADLINE_MS = 240_000L

        /** How long SIGKILL may take to be observed. */
        const val KILL_WAIT_MS = 2_000L
    }
}
