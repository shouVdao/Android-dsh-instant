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

    /** Archive opens only: the sidecar probe is bookkeeping, not an extraction. */
    private val zipOpens: List<String>
        get() = opens.filter { it.endsWith(".zip") }

    private fun install(
        bytes: ByteArray = RuntimeArchiveFixture.build(),
        paths: RuntimePaths = RuntimePaths(temporary.newFolder()),
        expectedAbi: String = RuntimeArchiveFixture.ABI,
        expectedNodeVersion: String? = RuntimeArchiveFixture.NODE_VERSION,
        sidecar: ByteArray? = null,
    ): Pair<RuntimeInstaller, RuntimePaths> {
        val installer = RuntimeInstaller(
            paths = paths,
            expectedAbi = expectedAbi,
            openAsset = { name ->
                opens += name
                when {
                    name.endsWith(".manifest.json") ->
                        ByteArrayInputStream(sidecar ?: ByteArray(0))
                    else -> ByteArrayInputStream(bytes)
                }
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
        assertEquals(listOf("runtime/dsh-runtime-arm64-v8a.zip"), zipOpens)
        assertTrue(paths.versionMarker.isFile)
        assertTrue(File(paths.current, "android/host-bootstrap.mjs").isFile)
        assertFalse("a verified install must not keep staging", paths.staging.exists())

        val second = installer.ensureInstalled()
        assertFalse(second.extracted)
        assertEquals(1, zipOpens.size)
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
        assertEquals(2, zipOpens.size)
    }

    @Test
    fun replacesALiveTreeWhenThePackagedArchiveChanged() {
        val fixed = RuntimeArchiveFixture.build(
            extra = mapOf("android/host-bootstrap.mjs" to "// host bootstrap, fixed\n".toByteArray()),
        )
        val (installer, paths) = install(bytes = fixed, sidecar = RuntimeArchiveFixture.sidecar(fixed))
        assertTrue(installer.ensureInstalled().extracted)
        assertTrue(File(paths.current, "android/host-bootstrap.mjs").readText().contains("fixed"))

        // An app update ships a different archive. The installed tree is perfectly
        // self-consistent — its marker matches the manifest inside the same tree — so a
        // marker-only check would keep booting the stale bootstrap forever.
        val stale = RuntimeArchiveFixture.build(
            extra = mapOf("android/host-bootstrap.mjs" to "// host bootstrap, stale\n".toByteArray()),
        )
        val upgraded = RuntimeInstaller(
            paths = paths,
            expectedAbi = RuntimeArchiveFixture.ABI,
            openAsset = { name ->
                val data = if (name.endsWith(".manifest.json")) {
                    RuntimeArchiveFixture.sidecar(stale)
                } else {
                    stale
                }
                ByteArrayInputStream(data)
            },
            expectedNodeVersion = RuntimeArchiveFixture.NODE_VERSION,
            syncPath = { _ -> },
        )

        val outcome = upgraded.ensureInstalled()

        assertTrue("the packaged runtime differs, so it must be extracted again", outcome.extracted)
        assertTrue(File(paths.current, "android/host-bootstrap.mjs").readText().contains("stale"))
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
        assertEquals(1, zipOpens.size)
    }

    @Test
    fun discardsACurrentTreeThatNoLongerMatchesItsMarker() {
        val (installer, paths) = install()
        installer.ensureInstalled()
        File(paths.current, RuntimeManifest.FILE_NAME).writeText("{}")

        assertTrue(installer.ensureInstalled().extracted)
        assertEquals(2, zipOpens.size)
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
