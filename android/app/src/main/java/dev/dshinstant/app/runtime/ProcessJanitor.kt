package dev.dshinstant.app.runtime

import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import java.io.File

/**
 * Process bookkeeping around the host process.
 *
 * The shell never trusts a PID by itself: Node and its children are killed only
 * after `/proc/<pid>/cmdline` proves the process is the bootstrap this app
 * started, which is what task 04 §2.3 requires ("校验 pid 文件以避免误杀").
 * Android has no `ProcessHandle`, so the process table is read directly.
 */
internal object ProcessJanitor {
    /** One `/proc/<pid>/stat` row. */
    data class StatEntry(val pid: Int, val parentPid: Int, val state: String)

    /**
     * Parse the `/proc/<pid>/stat` format, where the command name is parenthesised
     * and may itself contain spaces or parentheses.
     * @param line one line of `stat`.
     */
    fun parseStat(line: String): StatEntry? {
        val open = line.indexOf('(')
        val close = line.lastIndexOf(')')
        if (open <= 0 || close <= open) return null
        val pid = line.substring(0, open).trim().toIntOrNull() ?: return null
        val rest = line.substring(close + 1).trim().split(' ')
        if (rest.size < 2) return null
        return StatEntry(pid, rest[1].toIntOrNull() ?: return null, rest[0])
    }

    /** Whether `pid` currently exists. */
    fun isAlive(pid: Int): Boolean = pid > 0 && File("/proc/$pid").exists()

    /** Command line of `pid`, with NUL separators replaced by spaces; null when unreadable. */
    fun commandLineOf(pid: Int): String? = try {
        File("/proc/$pid/cmdline").readBytes().toString(Charsets.UTF_8).trimEnd('\u0000').replace('\u0000', ' ')
    } catch (_: Exception) {
        null
    }

    /**
     * Whether `pid` is the host bootstrap running from [runtimeDir].
     * @param pid candidate process id, usually from the PID file.
     * @param runtimeDir absolute path of `runtime/current`.
     */
    fun isHostBootstrap(pid: Int, runtimeDir: File): Boolean {
        if (!isAlive(pid)) return false
        val commandLine = commandLineOf(pid) ?: return false
        return commandLine.contains("host-bootstrap.mjs") && commandLine.contains(runtimeDir.absolutePath)
    }

    /** Every live child of [pid], read from `/proc`. */
    fun childrenOf(pid: Int): List<Int> = children(pid)

    /** Every live descendant of [pid], breadth first; the result is not ordered. */
    fun descendantsOf(pid: Int): List<Int> {
        val found = LinkedHashSet<Int>()
        val queue = ArrayDeque(childrenOf(pid))
        while (queue.isNotEmpty()) {
            val child = queue.removeFirst()
            if (!found.add(child)) continue
            queue.addAll(childrenOf(child))
        }
        return found.toList()
    }

    /** Send a signal to [pid], ignoring a process that is already gone. */
    fun kill(pid: Int, signal: Int = OsConstants.SIGKILL) {
        if (pid <= 0) return
        try {
            Os.kill(pid, signal)
        } catch (_: ErrnoException) {
            // ESRCH: already reaped, which is the expected end state.
        }
    }

    /** Kill [pid] and every descendant, deepest first so a shell cannot respawn its children. */
    fun killTree(pid: Int) {
        val descendants = descendantsOf(pid)
        descendants.asReversed().forEach { kill(it) }
        kill(pid)
    }

    /** Build the child index from `/proc`; an unreadable entry is skipped, not fatal. */
    private fun children(pid: Int): List<Int> {
        val entries = File("/proc").listFiles() ?: return emptyList()
        val result = ArrayList<Int>(4)
        for (entry in entries) {
            val childPid = entry.name.toIntOrNull() ?: continue
            val stat = try {
                parseStat(File("/proc/$childPid/stat").readText())
            } catch (_: Exception) {
                null
            }
            if (stat != null && stat.parentPid == pid) result.add(childPid)
        }
        return result
    }
}
