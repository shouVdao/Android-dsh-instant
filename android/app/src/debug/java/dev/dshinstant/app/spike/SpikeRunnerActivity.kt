package dev.dshinstant.app.spike

import android.app.Activity
import android.graphics.Color
import android.graphics.Typeface
import android.os.Build
import android.os.Bundle
import android.system.Os
import android.util.Log
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import org.json.JSONObject
import java.io.BufferedReader
import java.io.File
import java.io.FileOutputStream
import java.io.InputStreamReader
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * Debug-only on-device Spike verification trigger for Task 03 (S1/S2/S3).
 *
 * Runs strictly inside the App's own `untrusted_app` SELinux context under `targetSdk >= 35`.
 * Launch manually or via:
 *   adb shell am start -n dev.dshinstant.app/.spike.SpikeRunnerActivity --es mode all
 *   adb shell am start -n dev.dshinstant.app/.spike.SpikeRunnerActivity --es mode offline
 */
class SpikeRunnerActivity : Activity() {
    companion object {
        private const val TAG = "DshSpike"
        private const val EXTRA_MODE = "mode"
        private const val EXTRA_AUTORUN = "autorun"

        private val BUSYBOX_APPLETS = listOf(
            "sh", "ash", "ls", "cat", "tac", "sed", "awk", "grep", "egrep", "fgrep",
            "find", "tar", "gzip", "gunzip", "zcat", "unzip", "wc", "head", "tail",
            "cut", "sort", "uniq", "tr", "xargs", "mkdir", "rm", "rmdir", "cp", "mv",
            "chmod", "ln", "touch", "env", "printenv", "which", "diff", "patch",
            "echo", "printf", "test", "[", "true", "false", "pwd", "dirname",
            "basename", "realpath", "readlink", "stat", "date", "sleep", "mktemp",
            "tee", "seq", "yes", "uname", "id", "whoami", "ps", "kill", "timeout",
            "du", "df", "md5sum", "sha256sum", "base64", "od", "hexdump", "xxd",
            "cmp", "comm", "fold", "nl", "paste", "rev", "split", "strings", "expr",
            "nohup", "nice", "tty", "tree", "dd",
        )
    }

    private val executor = Executors.newSingleThreadExecutor()
    private lateinit var logView: TextView
    private lateinit var scrollView: ScrollView
    private val uiBuffer = StringBuilder()
    private val logLock = Any()
    @Volatile
    private var kotlinLogFile: File? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.parseColor("#111318"))
            setPadding(24, 48, 24, 24)
        }

        val controls = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
        }
        val runAllBtn = Button(this).apply {
            text = "Run Full Spike"
            setOnClickListener { triggerRun("all") }
        }
        val runOfflineBtn = Button(this).apply {
            text = "Run Offline pnpm"
            setOnClickListener { triggerRun("offline") }
        }
        controls.addView(runAllBtn)
        controls.addView(runOfflineBtn)
        root.addView(controls)

        logView = TextView(this).apply {
            setTextColor(Color.parseColor("#E6EDF3"))
            typeface = Typeface.MONOSPACE
            textSize = 11f
            setTextIsSelectable(true)
        }
        scrollView = ScrollView(this).apply {
            addView(logView)
        }
        root.addView(scrollView, LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            0,
            1f,
        ))
        setContentView(root)

        val mode = intent?.getStringExtra(EXTRA_MODE) ?: "all"
        val autorun = intent?.getBooleanExtra(EXTRA_AUTORUN, true) ?: true
        if (autorun) {
            triggerRun(mode)
        }
    }

    override fun onDestroy() {
        executor.shutdownNow()
        super.onDestroy()
    }

    private fun appendLog(line: String) {
        Log.i(TAG, line)
        synchronized(logLock) {
            kotlinLogFile?.let { file ->
                runCatching { file.appendText("$line\n") }
            }
        }
        runOnUiThread {
            uiBuffer.append(line).append('\n')
            logView.text = uiBuffer.toString()
            scrollView.post { scrollView.fullScroll(ScrollView.FOCUS_DOWN) }
        }
    }

    private fun triggerRun(mode: String) {
        uiBuffer.setLength(0)
        val spikeDir = File(filesDir, "spike").apply { mkdirs() }
        synchronized(logLock) {
            kotlinLogFile = File(spikeDir, "kotlin-$mode.log").apply { writeText("") }
        }
        appendLog("=== DSH Android Runtime Spike (mode=$mode) ===")
        executor.execute {
            runCatching { executeSpike(mode) }
                .onFailure { err ->
                    appendLog("FATAL_ERROR: ${err.javaClass.name}: ${err.message}")
                    Log.e(TAG, "Spike failed", err)
                }
        }
    }

    private fun executeSpike(mode: String) {
        val nativeLibDir = File(applicationInfo.nativeLibraryDir)
        val spikeDir = File(filesDir, "spike").apply { mkdirs() }
        val binDir = File(spikeDir, "bin").apply { mkdirs() }
        val tmpDir = File(spikeDir, "tmp").apply { mkdirs() }
        val homeDir = File(spikeDir, "home").apply { mkdirs() }
        val runtimeDir = File(spikeDir, "runtime").apply { mkdirs() }

        val selinux = runCatching {
            File("/proc/self/attr/current").readText().trim().trimEnd('\u0000')
        }.getOrElse { "unavailable: ${it.message}" }
        val uname = Os.uname()
        val kernel = "${uname.sysname} ${uname.release} ${uname.machine}"

        appendLog("Android=${Build.VERSION.RELEASE} (SDK ${Build.VERSION.SDK_INT}), targetSdk=${applicationInfo.targetSdkVersion}")
        appendLog("Kernel=$kernel")
        appendLog("SELinux=$selinux")
        appendLog("nativeLibraryDir=${nativeLibDir.absolutePath}")
        appendLog("filesDir=${filesDir.absolutePath}")

        val nativeFiles = nativeLibDir.listFiles()?.map { "${it.name}(${it.length()}B)" }?.sorted() ?: emptyList()
        appendLog("jniLibs=${nativeFiles.joinToString(", ")}")

        // 1. Stage symlinked bin/ pointing strictly to W^X-compliant nativeLibraryDir binaries
        val nodeBin = File(nativeLibDir, "libdsh_node.so")
        val bashBin = File(nativeLibDir, "libdsh_bash.so")
        val rgBin = File(nativeLibDir, "libdsh_rg.so")
        val busyboxBin = File(nativeLibDir, "libdsh_busybox.so")

        if (nodeBin.exists()) ensureSymlink(nodeBin, File(binDir, "node"))
        if (bashBin.exists()) ensureSymlink(bashBin, File(binDir, "bash"))
        if (rgBin.exists()) ensureSymlink(rgBin, File(binDir, "rg"))
        if (busyboxBin.exists()) {
            ensureSymlink(busyboxBin, File(binDir, "busybox"))
            for (applet in BUSYBOX_APPLETS) {
                ensureSymlink(busyboxBin, File(binDir, applet))
            }
        }

        // 2. Check 5.3.1: W^X negative confirmation — executing a copy inside filesDir MUST fail
        val wxNegative = runWxNegativeCheck(busyboxBin, spikeDir)
        appendLog("CHECK_5_3_1_WX_NEGATIVE=${wxNegative}")

        // 3. Extract spike scripts & optional runtime assets (pnpm.mjs, dsh headless tarball)
        extractAsset("spike/run-spike.mjs", File(spikeDir, "run-spike.mjs"))
        extractOptionalAsset("spike/android-shim.mjs", File(spikeDir, "android-shim.mjs"))
        extractOptionalAsset("spike/runtime/pnpm.mjs", File(runtimeDir, "pnpm.mjs"))
        extractOptionalAsset("spike/runtime/worker.js", File(runtimeDir, "worker.js"))

        val dshMarker = File(runtimeDir, "dsh/.staged-v1")
        val dshAssetName = when {
            assetExists("spike/runtime/dsh-headless.tar.gz.bin") -> "spike/runtime/dsh-headless.tar.gz.bin"
            assetExists("spike/runtime/dsh-headless.tar.gz") -> "spike/runtime/dsh-headless.tar.gz"
            else -> null
        }
        if (!dshMarker.exists() && dshAssetName != null) {
            val tarFile = File(runtimeDir, "dsh-headless.tar.gz")
            extractAsset(dshAssetName, tarFile)
            val dshDir = File(runtimeDir, "dsh").apply {
                deleteRecursively()
                mkdirs()
            }
            appendLog("Extracting $dshAssetName into ${dshDir.absolutePath} ...")
            val tarBin = File(binDir, "tar")
            val tarProc = ProcessBuilder(
                tarBin.absolutePath, "-xzf", tarFile.absolutePath, "-C", dshDir.absolutePath,
            ).redirectErrorStream(true).start()
            val tarOut = tarProc.inputStream.bufferedReader().readText()
            val tarCode = tarProc.waitFor()
            appendLog("dsh extract exit=$tarCode ${tarOut.take(300)}")
            tarFile.delete()
            if (tarCode == 0) {
                dshMarker.writeText("ok\n")
            }
        }

        // 4. Spawn libdsh_node.so --expose-internals run-spike.mjs inside App SELinux domain
        if (!nodeBin.exists()) {
            appendLog("ERROR: Missing ${nodeBin.absolutePath}")
            return
        }

        val pb = ProcessBuilder(
            nodeBin.absolutePath,
            "--expose-internals",
            File(spikeDir, "run-spike.mjs").absolutePath,
            "--mode",
            mode,
        ).apply {
            directory(spikeDir)
            redirectErrorStream(false)
            val env = environment()
            env["HOME"] = homeDir.absolutePath
            env["TMPDIR"] = tmpDir.absolutePath
            env["PATH"] = "${binDir.absolutePath}:/system/bin"
            env["DSH_NATIVE_LIB_DIR"] = nativeLibDir.absolutePath
            env["DSH_SPIKE_DIR"] = spikeDir.absolutePath
            env["DSH_RUNTIME_DIR"] = runtimeDir.absolutePath
            env["DSH_ANDROID_RELEASE"] = Build.VERSION.RELEASE
            env["DSH_ANDROID_SDK"] = Build.VERSION.SDK_INT.toString()
            env["DSH_TARGET_SDK"] = applicationInfo.targetSdkVersion.toString()
            env["DSH_KERNEL"] = kernel
            env["DSH_SELINUX_CONTEXT"] = selinux
            env["DSH_WX_NEGATIVE_JSON"] = wxNegative.toString()
        }

        val startMs = System.nanoTime()
        val proc = pb.start()
        val stdoutBuf = StringBuilder()
        val stderrBuf = StringBuilder()

        val errThread = Thread {
            BufferedReader(InputStreamReader(proc.errorStream)).useLines { lines ->
                lines.forEach { line ->
                    stderrBuf.append(line).append('\n')
                    appendLog("[stderr] $line")
                }
            }
        }.apply { start() }

        BufferedReader(InputStreamReader(proc.inputStream)).useLines { lines ->
            lines.forEach { line ->
                stdoutBuf.append(line).append('\n')
                appendLog("[stdout] $line")
            }
        }

        val finished = proc.waitFor(240, TimeUnit.SECONDS)
        if (!finished) {
            proc.destroyForcibly()
            appendLog("ERROR: Node spike timed out after 240s")
        }
        errThread.join(3000)
        val elapsedMs = (System.nanoTime() - startMs) / 1_000_000L
        val exitCode = if (finished) proc.exitValue() else -1
        appendLog("=== SPIKE_FINISHED mode=$mode exitCode=$exitCode elapsedMs=$elapsedMs ===")

        File(spikeDir, "last-run-$mode.log").writeText(
            "exitCode=$exitCode\nelapsedMs=$elapsedMs\n---STDOUT---\n$stdoutBuf\n---STDERR---\n$stderrBuf\n",
        )
    }

    private fun runWxNegativeCheck(sourceBin: File, spikeDir: File): JSONObject {
        val result = JSONObject()
        if (!sourceBin.exists()) {
            return result.put("passed", false).put("error", "source binary missing: ${sourceBin.name}")
        }
        val copy = File(spikeDir, "wx-forbidden-exec")
        sourceBin.copyTo(copy, overwrite = true)
        copy.setExecutable(true, false)
        result.put("path", copy.absolutePath)
        result.put("canExecute", copy.canExecute())
        return try {
            val p = ProcessBuilder(copy.absolutePath, "--help").redirectErrorStream(true).start()
            val out = p.inputStream.bufferedReader().readText().take(200)
            val code = p.waitFor()
            result.put("passed", false)
            result.put("unexpectedExecExitCode", code)
            result.put("output", out)
        } catch (e: Exception) {
            val msg = "${e.javaClass.name}: ${e.message}"
            val denied = msg.contains("Permission denied", ignoreCase = true) ||
                msg.contains("error=13", ignoreCase = true) ||
                msg.contains("EACCES", ignoreCase = true)
            result.put("passed", denied)
            result.put("error", msg)
        }
    }

    private fun ensureSymlink(target: File, link: File) {
        if (link.exists() || runCatching { Os.lstat(link.absolutePath) }.isSuccess) {
            link.delete()
        }
        Os.symlink(target.absolutePath, link.absolutePath)
    }

    private fun assetExists(path: String): Boolean {
        return try {
            assets.open(path).use { true }
        } catch (_: Exception) {
            false
        }
    }

    private fun extractOptionalAsset(assetPath: String, dest: File) {
        if (assetExists(assetPath)) {
            extractAsset(assetPath, dest)
        }
    }

    private fun extractAsset(assetPath: String, dest: File) {
        dest.parentFile?.mkdirs()
        assets.open(assetPath).use { input ->
            FileOutputStream(dest).use { output ->
                input.copyTo(output)
            }
        }
    }
}
