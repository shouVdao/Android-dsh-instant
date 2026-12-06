package dev.dshinstant.app.update

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

class UpdateVerifierTest {
    @get:Rule
    val tempFolder = TemporaryFolder()

    @Test
    fun `SemverVersion orders pre-releases below stable and compares numerically`() {
        val alpha0 = SemverVersion.parse("0.1.0-alpha.0")!!
        val alpha2 = SemverVersion.parse("0.1.0-alpha.2")!!
        val alpha10 = SemverVersion.parse("0.1.0-alpha.10")!!
        val stable = SemverVersion.parse("0.1.0")!!
        val next = SemverVersion.parse("0.2.0")!!

        assertTrue(alpha0 < alpha2)
        assertTrue(alpha2 < alpha10)
        assertTrue(alpha10 < stable)
        assertTrue(stable < next)
        assertEquals(0, SemverVersion.parse("v0.2.0")!!.compareTo(next))
        assertNull(SemverVersion.parse("not-a-version"))
    }

    @Test
    fun `UpdateManifestParser accepts valid HTTPS latest json with per-ABI asset override`() {
        val sha = "a".repeat(64)
        val armSha = "b".repeat(64)
        val json = """
            {
              "version": "0.2.0",
              "versionCode": 2,
              "sha256": "$sha",
              "apkUrl": "https://github.com/shouVdao/Android-dsh-instant/releases/download/v0.2.0/android-dsh-instant-0.2.0-arm64-v8a.apk",
              "releaseNotes": "Release 0.2.0",
              "minAndroidApi": 29,
              "assets": {
                "arm64-v8a": {
                  "apkUrl": "https://github.com/shouVdao/Android-dsh-instant/releases/download/v0.2.0/android-dsh-instant-0.2.0-arm64-v8a.apk",
                  "sha256": "$armSha",
                  "sizeBytes": 12345678
                }
              }
            }
        """.trimIndent()

        val parsed = UpdateManifestParser.parse(json, targetAbi = "arm64-v8a")
        assertEquals("0.2.0", parsed.version)
        assertEquals(2L, parsed.versionCode)
        assertEquals(armSha, parsed.sha256)
        assertEquals(29, parsed.minAndroidApi)
        assertEquals(12345678L, parsed.sizeBytes)
    }

    @Test(expected = IllegalArgumentException::class)
    fun `UpdateManifestParser rejects cleartext remote HTTP apkUrl`() {
        val json = """
            {
              "version": "0.2.0",
              "versionCode": 2,
              "sha256": "${"a".repeat(64)}",
              "apkUrl": "http://example.com/dsh.apk",
              "releaseNotes": "",
              "minAndroidApi": 29
            }
        """.trimIndent()
        UpdateManifestParser.parse(json)
    }

    @Test(expected = IllegalArgumentException::class)
    fun `UpdateManifestParser rejects missing or short SHA-256`() {
        val json = """
            {
              "version": "0.2.0",
              "versionCode": 2,
              "sha256": "deadbeef",
              "apkUrl": "https://github.com/shouVdao/Android-dsh-instant/releases/download/v0.2.0/app.apk",
              "releaseNotes": "",
              "minAndroidApi": 29
            }
        """.trimIndent()
        UpdateManifestParser.parse(json)
    }

    @Test(expected = IllegalArgumentException::class)
    fun `UpdateManifestParser rejects URLs with embedded credentials`() {
        UpdateManifestParser.validateUrl("https://user:pass@github.com/org/repo/releases/latest/download/latest.json")
    }

    @Test
    fun `UpdatePolicy enforces strictly increasing versionCode and minAndroidApi`() {
        val candidate = ReleaseMetadata(
            version = "0.2.0",
            versionCode = 2,
            sha256 = "c".repeat(64),
            apkUrl = "https://github.com/shouVdao/Android-dsh-instant/releases/download/v0.2.0/app.apk",
            releaseNotes = "notes",
            minAndroidApi = 31,
            abi = "arm64-v8a",
        )
        assertTrue(UpdatePolicy.evaluate("0.1.0-alpha.0", 1, 35, candidate) is UpdateCheckResult.UpdateAvailable)
        assertTrue(UpdatePolicy.evaluate("0.1.0-alpha.0", 2, 35, candidate) is UpdateCheckResult.UpToDate)
        assertTrue(UpdatePolicy.evaluate("0.3.0", 1, 35, candidate) is UpdateCheckResult.UpToDate)
        assertTrue(UpdatePolicy.evaluate("0.1.0-alpha.0", 1, 29, candidate) is UpdateCheckResult.IncompatibleApi)
    }

    @Test
    fun `UpdatePolicy throttles startup auto-check and respects opt-out`() {
        val now = 1_000_000_000L
        assertFalse(UpdatePolicy.shouldAutoCheck(false, now, 0L, true))
        assertTrue(UpdatePolicy.shouldAutoCheck(true, now, 0L, false))
        assertFalse(UpdatePolicy.shouldAutoCheck(true, now, now - 1_000L, true))
        assertTrue(UpdatePolicy.shouldAutoCheck(true, now, now - UpdatePolicy.AUTO_CHECK_INTERVAL_MS, true))
        assertFalse(UpdatePolicy.shouldAutoCheck(true, now, now - 60_000L, false))
        assertTrue(UpdatePolicy.shouldAutoCheck(true, now, now - UpdatePolicy.AUTO_CHECK_FAILURE_BACKOFF_MS, false))
        // Clock rollback treated as due
        assertTrue(UpdatePolicy.shouldAutoCheck(true, now, now + 10_000L, true))
    }

    @Test
    fun `ApkVerifier passes matching SHA-256 and deletes tampered file immediately`() {
        val file = File(tempFolder.root, "update.apk")
        file.writeBytes("authentic-apk-bytes".toByteArray())
        val expected = ApkVerifier.sha256Hex(file)
        assertEquals(expected, ApkVerifier.verifySha256OrDelete(file, expected))
        assertTrue(file.exists())

        // Flip 1 byte -> must throw SHA256_MISMATCH and delete file immediately
        val bytes = file.readBytes()
        bytes[0] = (bytes[0].toInt() xor 0x01).toByte()
        file.writeBytes(bytes)

        var caught: UpdateVerificationException? = null
        try {
            ApkVerifier.verifySha256OrDelete(file, expected)
        } catch (exc: UpdateVerificationException) {
            caught = exc
        }
        assertNotNull(caught)
        assertEquals(VerificationFailureReason.SHA256_MISMATCH, caught?.reason)
        assertFalse("Tampered APK must be deleted immediately", file.exists())
    }

    @Test
    fun `ApkVerifier signersMatch accepts exact match or v3 rotation lineage and rejects foreign key`() {
        val certA = "1".repeat(64)
        val certB = "2".repeat(64)
        val certC = "3".repeat(64)

        assertTrue(ApkVerifier.signersMatch(setOf(certA), setOf(certA), setOf(certA)))
        // Rotated from A -> B (lineage includes A)
        assertTrue(ApkVerifier.signersMatch(setOf(certB), setOf(certA, certB), setOf(certA)))
        // Foreign cert C
        assertFalse(ApkVerifier.signersMatch(setOf(certC), setOf(certC), setOf(certA)))
        // Empty sets
        assertFalse(ApkVerifier.signersMatch(emptySet(), emptySet(), setOf(certA)))
    }

    @Test
    fun `UpdateFileProvider rejects path traversal and non-apk names`() {
        assertTrue(UpdateFileProvider.isSafeApkFileName("android-dsh-instant-0.2.0-2.apk"))
        assertFalse(UpdateFileProvider.isSafeApkFileName("../evil.apk"))
        assertFalse(UpdateFileProvider.isSafeApkFileName("sub/app.apk"))
        assertFalse(UpdateFileProvider.isSafeApkFileName("app.txt"))
        assertFalse(UpdateFileProvider.isSafeApkFileName(".hidden.apk"))
    }
}
