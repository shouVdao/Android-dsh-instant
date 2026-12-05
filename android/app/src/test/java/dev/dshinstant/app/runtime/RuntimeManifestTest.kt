package dev.dshinstant.app.runtime

import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class RuntimeManifestTest {

    private val digest = "0123456789abcdef".repeat(4)

    private fun manifest(files: String, tree: String = digest) = """
        {
          "manifestVersion": 1,
          "dshVersion": "0.2.3-alpha.3",
          "nodeVersion": "24.23.0",
          "abi": "arm64-v8a",
          "sha256": "$tree",
          "files": $files
        }
    """.trimIndent()

    @Test
    fun parsesDigestRecordsWithSizes() {
        val parsed = RuntimeManifest.parse(manifest("""{"package.json": {"sha256": "$digest", "bytes": 42}}"""))
        assertEquals(42L, parsed.files.getValue("package.json").bytes)
        assertEquals(digest, parsed.files.getValue("package.json").sha256)
    }

    @Test
    fun parsesBareDigestsAsUnknownSize() {
        val parsed = RuntimeManifest.parse(manifest("""{"package.json": "$digest"}"""))
        assertEquals(-1L, parsed.files.getValue("package.json").bytes)
    }

    @Test
    fun rejectsAValueThatIsNeitherDigestNorRecord() {
        val error = assertThrows(IllegalArgumentException::class.java) {
            RuntimeManifest.parse(manifest("""{"package.json": 7}"""))
        }
        assertTrue(error.message!!.contains("not a digest or a record"))
    }

    @Test
    fun rejectsAMalformedDigest() {
        val error = assertThrows(IllegalArgumentException::class.java) {
            RuntimeManifest.parse(manifest("""{"package.json": "not-a-digest"}"""))
        }
        assertTrue(error.message!!.contains("not a hex digest"))
    }
}
