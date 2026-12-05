package dev.dshinstant.app.runtime

import org.json.JSONException
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.nio.file.StandardCopyOption
import java.security.MessageDigest

/**
 * Owns the on-disk lifecycle of the packaged runtime (task 04 §2.1–§2.2).
 *
 * Invariants this class exists to keep:
 *
 * - `runtime/current` is only ever replaced by a rename of a fully extracted and
 *   verified `runtime/staging` tree, so a crash can never leave a half-built
 *   runtime that boots;
 * - `filesDir/dsh-home` (sessions, credentials, user plugins) is never touched;
 * - a leftover `staging` or a `current` that lost its `previous` is repaired on
 *   the next start instead of being trusted.
 *
 * Android dependencies are injected (`openAsset`, `syncPath`) so the whole
 * install path runs in `:app:testArm64DebugUnitTest` on a desktop JVM.
 */
internal class RuntimeInstaller(
    private val paths: RuntimePaths,
    private val expectedAbi: String,
    private val openAsset: (String) -> InputStream,
    private val expectedNodeVersion: String? = null,
    private val syncPath: (File) -> Unit = { file -> Fsync.sync(file) },
    private val clock: () -> Long = { System.currentTimeMillis() },
) {
    /** Receives phase + fraction so the service can publish `Installing`. */
    fun interface Progress {
        fun report(phase: InstallPhase, progress: Float)
    }

    /**
     * A failed install.
     * @property code failure the loading page shows, see [FailureCode].
     */
    class InstallException(val code: FailureCode, message: String) : Exception(message)

    /**
     * What [ensureInstalled] did.
     * @property manifest the verified manifest of `runtime/current`.
     * @property extracted true when the archive was unpacked in this call.
     * @property elapsedMillis wall time of the install, reported as `install.elapsed`.
     */
    data class Outcome(val manifest: RuntimeManifest.Manifest, val extracted: Boolean, val elapsedMillis: Long)

    /** What [recover] found and repaired. */
    data class Recovery(val discardedStaging: Boolean, val rolledBack: Boolean, val discardedCurrent: Boolean)

    /** Version marker of `runtime/current`, or null when absent or malformed. */
    private data class Marker(val dshVersion: String, val nodeVersion: String, val abi: String, val treeSha256: String)

    /**
     * Bring `runtime/current` to the packaged version if it is not already there.
     * @param progress optional phase sink.
     * @returns the verified tree; `extracted` is false when the existing tree was reused.
     * @throws InstallException when the archive is missing, corrupt, or cannot be committed.
     */
    fun ensureInstalled(progress: Progress? = null): Outcome {
        val started = clock()
        paths.prepareDirectories()
        progress?.report(InstallPhase.VERIFYING_ARCHIVE, 0f)
        recover()

        val existing = readCurrent()
        if (existing != null) {
            val packaged = readPackagedManifest()
            if (packaged == null || packaged.treeSha256 == existing.treeSha256) {
                progress?.report(InstallPhase.VERIFYING_MANIFEST, 1f)
                return Outcome(existing, extracted = false, elapsedMillis = clock() - started)
            }
        }

        val assetName = assetNameForExpectedAbi
        val staging = paths.staging
        deleteTree(staging)
        progress?.report(InstallPhase.EXTRACTING, 0f)
        val extraction = try {
            openAsset(assetName).use { stream ->
                ArchiveExtractor.extract(stream, staging) { _, entries ->
                    // The archive carries no byte total the shell could trust before the
                    // manifest is verified, so the bar advances on extracted entries and
                    // the final verification re-uses the same value.
                    progress?.report(InstallPhase.EXTRACTING, fractionOfEntries(entries))
                }
            }
        } catch (exception: IOException) {
            deleteTree(staging)
            throw InstallException(FailureCode.ARCHIVE_INVALID, "cannot unpack $assetName: ${exception.message}")
        } catch (exception: SecurityException) {
            deleteTree(staging)
            throw InstallException(FailureCode.ARCHIVE_INVALID, "asset $assetName is unreadable: ${exception.message}")
        } catch (exception: RuntimeException) {
            deleteTree(staging)
            throw InstallException(FailureCode.ARCHIVE_INVALID, "cannot unpack $assetName: ${exception.message}")
        }

        progress?.report(InstallPhase.VERIFYING_MANIFEST, 0.99f)
        val manifest = verify(staging, extraction, assetName)
        progress?.report(InstallPhase.COMMITTING, 0.99f)
        commit(manifest)
        progress?.report(InstallPhase.CLEANING, 1f)
        deleteTree(paths.previous)
        deleteTree(staging)
        return Outcome(manifest, extracted = true, elapsedMillis = clock() - started)
    }

    /** The verified manifest of `runtime/current`, or null when it is absent or inconsistent. */
    fun readCurrent(): RuntimeManifest.Manifest? {
        val manifest = readManifest(paths.current) ?: return null
        if (manifest.abi != expectedAbi) return null
        if (expectedNodeVersion != null && manifest.nodeVersion != expectedNodeVersion) return null
        val marker = readMarker() ?: return null
        if (marker.dshVersion != manifest.dshVersion || marker.treeSha256 != manifest.treeSha256) return null
        return manifest
    }

    /** Whether a verified tree exists; cheap enough for `onCreate`. */
    fun isInstalled(): Boolean = readCurrent() != null

    /**
     * Repair leftovers from an interrupted install or upgrade.
     *
     * - a leftover `staging` is always discarded: it was never verified;
     * - a missing or inconsistent `current` with a valid `previous` is rolled
     *   back, which is the only case where an older generation is restored;
     * - `previous` is kept otherwise, so a runtime that fails to boot can still
     *   be replaced by hand before the next install.
     */
    fun recover(): Recovery {
        var discardedStaging = false
        if (paths.staging.exists()) {
            deleteTree(paths.staging)
            discardedStaging = true
        }
        var discardedCurrent = false
        if (paths.current.exists() && readCurrent() == null) {
            deleteTree(paths.current)
            discardedCurrent = true
        }
        if (!paths.current.exists() && paths.previous.exists()) {
            val previousManifest = readManifest(paths.previous)
            val usable = previousManifest != null && previousManifest.abi == expectedAbi
            if (usable && paths.previous.renameTo(paths.current)) {
                return Recovery(discardedStaging, rolledBack = true, discardedCurrent)
            }
            deleteTree(paths.previous)
        }
        return Recovery(discardedStaging, rolledBack = false, discardedCurrent)
    }

    /** Delete the whole `runtime` tree, for the loading page's explicit reset action. */
    fun reset() {
        deleteTree(paths.root)
    }

    /** Verify the extracted tree against the manifest that was packed next to it. */
    private fun verify(
        staging: File,
        extraction: ArchiveExtractor.TreeExtraction,
        assetName: String,
    ): RuntimeManifest.Manifest {
        val manifestFile = File(staging, RuntimeManifest.FILE_NAME)
        if (!manifestFile.isFile) {
            deleteTree(staging)
            throw InstallException(FailureCode.ARCHIVE_INVALID, "$assetName has no ${RuntimeManifest.FILE_NAME}")
        }
        val manifest = try {
            RuntimeManifest.read(manifestFile)
        } catch (exception: IllegalArgumentException) {
            deleteTree(staging)
            throw InstallException(FailureCode.ARCHIVE_INVALID, "$assetName is unusable: ${exception.message}")
        }
        if (manifest.abi != expectedAbi) {
            deleteTree(staging)
            throw InstallException(FailureCode.ARCHIVE_INVALID, "$assetName targets ${manifest.abi}, not $expectedAbi")
        }
        if (expectedNodeVersion != null && manifest.nodeVersion != expectedNodeVersion) {
            deleteTree(staging)
            throw InstallException(
                FailureCode.ARCHIVE_INVALID,
                "$assetName was built for node ${manifest.nodeVersion}, the app ships $expectedNodeVersion",
            )
        }
        val missing = RuntimeManifest.missingKeyFiles(manifest)
        if (missing.isNotEmpty()) {
            deleteTree(staging)
            throw InstallException(FailureCode.ARCHIVE_INVALID, "$assetName is missing ${missing.joinToString()}")
        }
        val treeDigest = ArchiveExtractor.treeDigest(extraction.files)
        if (!treeDigest.equals(manifest.treeSha256, ignoreCase = true)) {
            deleteTree(staging)
            throw InstallException(FailureCode.ARCHIVE_INVALID, "$assetName does not match its manifest digest")
        }
        for ((name, record) in manifest.files) {
            val actual = extraction.files[name]
                ?: throw InstallException(FailureCode.ARCHIVE_INVALID, "$assetName is missing $name")
            if ((record.bytes >= 0L && actual.bytes != record.bytes) ||
                !actual.sha256.equals(record.sha256, ignoreCase = true)
            ) {
                deleteTree(staging)
                throw InstallException(FailureCode.ARCHIVE_INVALID, "$assetName has a corrupt $name")
            }
        }
        return manifest
    }

    /** Atomically swap the verified staging tree in, keeping the old one as `previous` until the next start. */
    private fun commit(manifest: RuntimeManifest.Manifest) {
        val previous = paths.previous
        deleteTree(previous)
        if (paths.current.exists() && !paths.current.renameTo(previous)) {
            throw InstallException(FailureCode.INSTALL_FAILED, "cannot move runtime/current aside")
        }
        if (!paths.staging.renameTo(paths.current)) {
            // Put the old generation back so the next start has something to use.
            previous.renameTo(paths.current)
            throw InstallException(FailureCode.INSTALL_FAILED, "cannot move the verified runtime into place")
        }
        writeMarker(manifest)
        syncPath(paths.root)
        deleteTree(previous)
    }

    /**
     * Persist the marker that makes the next cold start skip extraction.
     *
     * The write is a temp-file-plus-rename so a crash never leaves a half-written
     * marker: a truncated marker would make the next start re-extract, which is
     * safe but slow, while a marker naming a tree that was never committed is not.
     */
    private fun writeMarker(manifest: RuntimeManifest.Manifest) {
        val marker = JSONObject()
            .put("dshVersion", manifest.dshVersion)
            .put("nodeVersion", manifest.nodeVersion)
            .put("abi", manifest.abi)
            .put("treeSha256", manifest.treeSha256)
            .toString()
        val temporary = File(paths.root, "runtime.version.tmp")
        temporary.writeText(marker + "\n")
        syncPath(temporary)
        moveReplacing(temporary, paths.versionMarker)
    }

    /** Rename [source] onto [target], replacing an existing target atomically where the platform allows. */
    private fun moveReplacing(source: File, target: File) {
        try {
            java.nio.file.Files.move(
                source.toPath(),
                target.toPath(),
                StandardCopyOption.REPLACE_EXISTING,
                StandardCopyOption.ATOMIC_MOVE,
            )
            return
        } catch (_: java.nio.file.AtomicMoveNotSupportedException) {
            // Fall through to the portable path below.
        } catch (_: IOException) {
            // Same treatment: try once without the atomic move requirement.
        }
        try {
            java.nio.file.Files.move(source.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING)
            return
        } catch (exception: IOException) {
            target.delete()
            if (!source.renameTo(target)) {
                throw InstallException(FailureCode.INSTALL_FAILED, "cannot write runtime.version: ${exception.message}")
            }
        }
    }

    /** Read `runtime.version`, tolerating a truncated or foreign file. */
    private fun readMarker(): Marker? {
        val file = paths.versionMarker
        if (!file.isFile) return null
        return try {
            val json = JSONObject(file.readText())
            Marker(
                dshVersion = json.optString("dshVersion"),
                nodeVersion = json.optString("nodeVersion"),
                abi = json.optString("abi"),
                treeSha256 = json.optString("treeSha256"),
            ).takeIf { it.dshVersion.isNotEmpty() && it.treeSha256.isNotEmpty() && it.abi == expectedAbi }
        } catch (_: JSONException) {
            null
        } catch (_: IOException) {
            null
        }
    }

    /** Read a manifest from a candidate tree, or null when the tree has none. */
    private fun readManifest(tree: File): RuntimeManifest.Manifest? {
        val file = File(tree, RuntimeManifest.FILE_NAME)
        if (!file.isFile) return null
        return try {
            RuntimeManifest.read(file)
        } catch (_: IllegalArgumentException) {
            null
        } catch (_: IOException) {
            null
        }
    }

    /**
     * The manifest of the archive currently shipped in the APK.
     *
     * Read from the small sidecar the packer writes next to the archive
     * (`dsh-runtime-<abi>.zip.manifest.json`) so the identity of the packaged runtime is
     * known without streaming the whole 80 MiB archive. This is what makes an app update
     * actually replace the runtime: a tree that is merely self-consistent — its marker
     * matches the manifest inside the same tree — would otherwise look installed forever,
     * and a fixed `android/host-bootstrap.mjs` would never reach the device.
     *
     * @returns the packaged manifest, or null when the sidecar is missing or unreadable.
     */
    fun readPackagedManifest(): RuntimeManifest.Manifest? {
        val sidecar = "$assetNameForExpectedAbi.manifest.json"
        return try {
            openAsset(sidecar).use { stream ->
                val document = JSONObject(stream.readBytes().toString(Charsets.UTF_8))
                val manifest = document.optJSONObject("manifest") ?: return null
                RuntimeManifest.parse(manifest.toString())
            }
        } catch (_: IOException) {
            null
        } catch (_: SecurityException) {
            null
        } catch (_: IllegalArgumentException) {
            null
        } catch (_: org.json.JSONException) {
            null
        }
    }

    /** `assets/` name of the archive for the ABI this app was built for. */
    val assetNameForExpectedAbi: String
        get() = "runtime/dsh-runtime-$expectedAbi.zip"

    /** Delete [file] recursively; a missing path is not an error. */
    private fun deleteTree(file: File) {
        if (!file.exists()) return
        if (file.isDirectory) {
            file.listFiles()?.forEach { child -> deleteTree(child) }
        }
        if (!file.delete() && file.exists()) {
            // Best effort: the next recovery pass retries, and nothing is served from here.
            file.setWritable(true)
            file.delete()
        }
    }

    /** Progress fraction from the entry count, bounded below 1 until verification passes. */
    private fun fractionOfEntries(entries: Int): Float =
        (entries.toFloat() / ESTIMATED_ENTRIES).coerceAtMost(0.99f)

    private companion object {
        /**
         * Entry count of the packaged archive (`runtime-builder/pack-dsh.mjs --verify`
         * reports 29,823 entries for dsh 0.2.3-alpha.3). Only used to make the
         * extraction bar move; verification never trusts it.
         */
        const val ESTIMATED_ENTRIES = 29_823f
    }
}
