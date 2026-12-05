package dev.dshinstant.app.runtime

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.ByteArrayInputStream
import java.io.File

/**
 * Covers the install lifecycle on the desktop JVM. Everything Android-specific is
 * injected (`openAsset`, `syncPath`), which is what makes §2.2's invariants —
 * verify before commit, never boot a half-built tree, never touch `dsh-home` —
 * testable without a device.
 */
class RuntimeInstallerTest {
    @get:Rule
    val temporary = TemporaryFolder()

    private val opens = mutableListOf<String>()

    private fun install(
        bytes: ByteArray = RuntimeArchiveFixture.build(),
        paths: RuntimePaths = RuntimePaths(temporary.newFolder()),
        expectedAbi: String = RuntimeArchiveFixture.ABI,
        expectedNodeVersion: String? = RuntimeArchiveFixture.NODE_VERSION,
    ): Pair<RuntimeInstaller, RuntimePaths> {
        val installer = RuntimeInstaller(
            paths = paths,
            expectedAbi = expectedAbi,
            openAsset = { name ->
                opens += name
                ByteArrayInputStream(bytes)
            },
            expectedNodeVersion = expectedNodeVersion,
            syncPath = { _ -> },
        )
        return installer to paths
    }

    @Test
    fun installsTheArchiveThenReusesTheVerifiedTree() {
        val (installer, paths) = install()

        val first = installer.ensureInstalled()
        assertTrue(first.extracted)
        assertEquals(RuntimeArchiveFixture.DSH_VERSION, first.manifest.dshVersion)
        assertEquals(listOf("runtime/dsh-runtime-arm64-v8a.zip"), opens)
        assertTrue(paths.versionMarker.isFile)
        assertTrue(File(paths.current, "android/host-bootstrap.mjs").isFile)
        assertFalse("a verified install must not keep staging", paths.staging.exists())

        val second = installer.ensureInstalled()
        assertFalse(second.extracted)
        assertEquals(1, opens.size)
        assertTrue(installer.isInstalled())
    }

    @Test
    fun rejectsAnArchiveWhoseKeyFileDoesNotMatchTheManifest() {
        val (installer, paths) = install(bytes = RuntimeArchiveFixture.build(corrupt = setOf("pnpm.mjs")))

        val failure = failureOf { installer.ensureInstalled() }

        assertEquals(FailureCode.ARCHIVE_INVALID, failure.code)
        assertFalse(paths.current.exists())
        assertFalse(paths.staging.exists())
        assertFalse(installer.isInstalled())
    }

    @Test
    fun rejectsAnArchiveWhoseTreeDigestIsWrong() {
        val (installer, paths) = install(
            bytes = RuntimeArchiveFixture.build(editManifest = { manifest -> manifest.put("sha256", "0".repeat(64)) }),
        )

        val failure = failureOf { installer.ensureInstalled() }

        assertEquals(FailureCode.ARCHIVE_INVALID, failure.code)
        assertTrue(failure.message!!.contains("manifest digest"))
        assertFalse(paths.current.exists())
    }

    @Test
    fun rejectsAnArchiveBuiltForAnotherAbi() {
        val (installer, _) = install(bytes = RuntimeArchiveFixture.build(abi = "x86_64"))

        val failure = failureOf { installer.ensureInstalled() }

        assertEquals(FailureCode.ARCHIVE_INVALID, failure.code)
        assertTrue(failure.message!!.contains("x86_64"))
    }

    @Test
    fun rejectsAnArchiveBuiltForAnotherNodeVersion() {
        val (installer, _) = install(bytes = RuntimeArchiveFixture.build(nodeVersion = "26.0.0"))

        val failure = failureOf { installer.ensureInstalled() }

        assertEquals(FailureCode.ARCHIVE_INVALID, failure.code)
        assertTrue(failure.message!!.contains("26.0.0"))
    }

    @Test
    fun reExtractsWhenTheVersionMarkerIsGone() {
        val (installer, paths) = install()
        installer.ensureInstalled()

        assertTrue(paths.versionMarker.delete())

        assertTrue(installer.ensureInstalled().extracted)
        assertEquals(2, opens.size)
    }

    @Test
    fun discardsAnUnverifiedStagingLeftoverBeforeExtracting() {
        val (installer, paths) = install()
        val leftover = File(paths.staging, "half/extracted/file.js")
        leftover.parentFile!!.mkdirs()
        leftover.writeText("incomplete")

        val outcome = installer.ensureInstalled()

        assertTrue(outcome.extracted)
        assertFalse(File(paths.staging, "half").exists())
        assertTrue(File(paths.current, "package.json").isFile)
    }

    @Test
    fun rollsBackAPreviousTreeWhenCurrentIsMissing() {
        val (installer, paths) = install()
        installer.ensureInstalled()
        assertTrue(paths.current.renameTo(paths.previous))

        val outcome = installer.ensureInstalled()

        assertFalse("a valid previous generation must be reused", outcome.extracted)
        assertTrue(paths.current.isDirectory)
        assertFalse(paths.previous.exists())
        assertEquals(1, opens.size)
    }

    @Test
    fun discardsACurrentTreeThatNoLongerMatchesItsMarker() {
        val (installer, paths) = install()
        installer.ensureInstalled()
        File(paths.current, RuntimeManifest.FILE_NAME).writeText("{}")

        assertTrue(installer.ensureInstalled().extracted)
        assertEquals(2, opens.size)
        assertTrue(installer.isInstalled())
    }

    @Test
    fun neverTouchesUserData() {
        val (installer, paths) = install()
        val session = File(paths.home, "sessions/2026-12-05/session.jsonl")
        session.parentFile!!.mkdirs()
        session.writeText("{\"keep\":true}\n")
        val plugin = File(paths.home, "profiles/android/plugins/mine/index.js")
        plugin.parentFile!!.mkdirs()
        plugin.writeText("export default 1\n")

        installer.ensureInstalled()

        assertEquals("{\"keep\":true}\n", session.readText())
        assertEquals("export default 1\n", plugin.readText())
    }

    @Test
    fun resetRemovesOnlyTheRuntimeTree() {
        val (installer, paths) = install()
        installer.ensureInstalled()
        val marker = File(paths.home, "keep.txt")
        marker.writeText("user data")

        installer.reset()

        assertFalse(paths.root.exists())
        assertFalse(installer.isInstalled())
        assertEquals("user data", marker.readText())
    }

    @Test
    fun reportsEveryPhaseInOrder() {
        val (installer, _) = install()
        val phases = mutableListOf<InstallPhase>()
        val progress = mutableListOf<Float>()

        installer.ensureInstalled { phase, fraction ->
            phases += phase
            progress += fraction
        }

        assertEquals(InstallPhase.VERIFYING_ARCHIVE, phases.first())
        assertEquals(InstallPhase.CLEANING, phases.last())
        assertTrue(phases.contains(InstallPhase.EXTRACTING))
        assertTrue(phases.contains(InstallPhase.VERIFYING_MANIFEST))
        assertTrue(phases.contains(InstallPhase.COMMITTING))
        assertTrue(progress.all { it in 0f..1f })
    }

    private fun failureOf(block: () -> Unit): RuntimeInstaller.InstallException {
        try {
            block()
        } catch (failure: RuntimeInstaller.InstallException) {
            return failure
        }
        throw AssertionError("install should have failed")
    }
}
