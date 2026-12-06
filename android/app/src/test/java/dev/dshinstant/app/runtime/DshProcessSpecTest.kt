package dev.dshinstant.app.runtime

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

/**
 * The process contract of task 04 §2.3: exact argv, fixed cwd, and an environment
 * that inherits nothing dangerous and carries no credential.
 */
class DshProcessSpecTest {
    @get:Rule
    val temporary = TemporaryFolder()

    private lateinit var paths: RuntimePaths
    private lateinit var nativeLibraryDir: File
    private lateinit var process: DshProcess

    @Before
    fun setUp() {
        paths = RuntimePaths(temporary.newFolder("files"))
        nativeLibraryDir = temporary.newFolder("lib")
        process = DshProcess(paths, nativeLibraryDir, LogRedactor())
    }

    @Test
    fun buildsTheDocumentedArgumentVector() {
        val spec = process.spec()
        val command = spec.command

        assertEquals(File(paths.envBin, "node").absolutePath, command.first())
        assertEquals(listOf("--expose-internals", "--max-old-space-size=320"), command.subList(1, 3))
        assertEquals("--import", command[3])
        assertEquals(File(paths.current, "android/preload.mjs").absolutePath, command[4])
        assertEquals(File(paths.current, "android/host-bootstrap.mjs").absolutePath, command[5])
        assertEquals(paths.current, spec.workingDirectory)

        val arguments = command.drop(6)
        assertTrue("--socket ${paths.hostSocketFile.absolutePath}" in joinPair(arguments, "--socket"))
        assertTrue("--socket-kind filesystem" in joinPair(arguments, "--socket-kind"))
        assertFalse(arguments.contains("--login-file"))
        assertTrue("--profile android" in joinPair(arguments, "--profile"))
        assertTrue("--host 127.0.0.1" in joinPair(arguments, "--host"))
        assertTrue("--port 0" in joinPair(arguments, "--port"))
        assertEquals("--deadline-ms 240000", joinPair(arguments, "--deadline-ms"))
        // `--no-open` is not part of this argv: the packaged bootstrap adds it when it
        // rewrites process.argv for the upstream CLI, which is asserted by the
        // runtime-builder smoke test rather than here.
        assertTrue(arguments.none { argument -> argument == "--no-open" })
    }

    @Test
    fun pointsTheRuntimeAtPrivateWritableState() {
        val environment = process.spec().environment

        assertEquals(paths.home.absolutePath, environment["DSH_HOME"])
        assertEquals(paths.home.absolutePath, environment["HOME"])
        assertEquals(paths.envTmp.absolutePath, environment["TMPDIR"])
        assertTrue(environment.getValue("PATH").startsWith(paths.envBin.absolutePath))
        assertEquals(nativeLibraryDir.absolutePath, environment["DSH_NATIVE_LIB_DIR"])
        assertEquals(paths.current.absolutePath, environment["DSH_RUNTIME_DIR"])
        assertEquals(File(paths.envBin, "node").absolutePath, environment["DSH_NODE_BIN"])
        assertEquals(paths.capabilitySocketFile.absolutePath, environment["DSH_ANDROID_CAPABILITY_SOCKET"])
    }

    @Test
    fun carriesNoCredentialOrInheritedRedirect() {
        val environment = process.spec().environment

        val forbidden = Regex("(?i)(token|secret|password|credential|authorization|api[_-]?key)")
        assertFalse(environment.keys.any { key -> forbidden.containsMatchIn(key) })
        assertFalse(environment.values.any { value -> forbidden.containsMatchIn(value) })
        // Nothing from the shell's own environment may leak in: only the explicit allow-list is set.
        assertFalse(environment.containsKey("LD_PRELOAD"))
        assertFalse(environment.containsKey("NODE_OPTIONS"))
    }

    @Test
    fun buildsLeanClientProfileArgumentVectorWithSmallerHeap() {
        val spec = process.spec(AndroidProfile.CLIENT_PROFILE_NAME)
        val command = spec.command

        assertEquals(listOf("--expose-internals", "--max-old-space-size=160"), command.subList(1, 3))
        val arguments = command.drop(6)
        assertTrue("--profile android-client" in joinPair(arguments, "--profile"))
    }

    /** Rebuild `--flag value` out of an argv tail so assertions can name the pair. */
    private fun joinPair(arguments: List<String>, flag: String): String {
        val index = arguments.indexOf(flag)
        if (index < 0 || index + 1 >= arguments.size) return flag
        return "$flag ${arguments[index + 1]}"
    }
}
