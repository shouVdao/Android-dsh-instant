package dev.dshinstant.app.runtime

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

/**
 * Covers [ArchiveExtractor] on the desktop JVM: the digests it produces must be
 * the ones `runtime-builder/pack-dsh.mjs` recorded, and a malicious archive must
 * never write outside the staging directory (task 04 §5.3).
 */
class ArchiveExtractorTest {
    @get:Rule
    val temporary = TemporaryFolder()

    @Test
    fun extractsEveryEntryWithThePackerDigests() {
        val archive = RuntimeArchiveFixture.build()
        val destination = temporary.newFolder("staging")

        val extracted = ArchiveExtractor.extract(ByteArrayInputStream(archive), destination)

        assertEquals(RuntimeArchiveFixture.REQUIRED.keys + setOf("worker.js", RuntimeManifest.FILE_NAME), extracted.files.keys)
        assertTrue(File(destination, "node_modules/@deepseek-ai/dsh/package.json").isFile)

        // The digest the installer compares against must be reproducible from what is on disk.
        val manifest = RuntimeManifest.read(File(destination, RuntimeManifest.FILE_NAME))
        assertEquals(manifest.treeSha256, ArchiveExtractor.treeDigest(extracted.files))
        assertEquals(manifest.treeSha256, ArchiveExtractor.treeDigest(RuntimeArchiveFixture.entriesOf(archive)))
    }

    @Test
    fun treeDigestIgnoresTheManifestItself() {
        val entries = RuntimeArchiveFixture.entriesOf(RuntimeArchiveFixture.build())
        val withoutManifest = entries - RuntimeManifest.FILE_NAME

        assertEquals(ArchiveExtractor.treeDigest(withoutManifest), ArchiveExtractor.treeDigest(entries))
    }

    @Test
    fun reportsProgressForEveryEntry() {
        val destination = temporary.newFolder("progress")
        var lastEntries = 0
        var calls = 0

        ArchiveExtractor.extract(ByteArrayInputStream(RuntimeArchiveFixture.build()), destination) { _, entries ->
            calls += 1
            lastEntries = entries
        }

        assertTrue("extraction should report progress", calls > 0)
        assertEquals(7, lastEntries)
    }

    @Test
    fun rejectsEntriesThatEscapeTheDestination() {
        for (name in listOf("../escape.txt", "a/../../escape.txt", "/absolute.txt", "windows\\style.txt", "a//b.txt")) {
            val destination = temporary.newFolder("slip-${name.hashCode()}")
            try {
                ArchiveExtractor.extract(ByteArrayInputStream(archiveWith(name)), destination)
                throw AssertionError("$name should have been rejected")
            } catch (expected: IOException) {
                assertTrue(expected.message!!.contains("escapes the runtime directory"))
            }
            assertFalse(File(destination.parentFile, "escape.txt").exists())
        }
    }

    @Test
    fun safeEntryNameRules() {
        val accepted = listOf("package.json", "node_modules/@deepseek-ai/dsh/lib/bin.js", "a.b-c_d/e")
        accepted.forEach { name -> assertTrue(name, ArchiveExtractor.isSafeEntryName(name)) }

        val rejected = listOf(
            "",
            "/absolute",
            "\\absolute",
            "C:/windows",
            "a\\b",
            "../up",
            "a/../up",
            "a//empty",
            "a/",
            "nul\u0000byte",
        )
        rejected.forEach { name -> assertFalse(name, ArchiveExtractor.isSafeEntryName(name)) }
    }

    /** One-entry archive carrying a hostile name. */
    private fun archiveWith(name: String): ByteArray {
        val bytes = ByteArrayOutputStream()
        ZipOutputStream(bytes).use { zip ->
            zip.putNextEntry(ZipEntry(name))
            zip.write("evil".toByteArray())
            zip.closeEntry()
        }
        return bytes.toByteArray()
    }
}
