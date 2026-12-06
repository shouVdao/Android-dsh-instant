package dev.dshinstant.app.update

import android.content.Context
import android.content.pm.PackageInfo
import android.content.pm.PackageManager
import android.content.pm.Signature
import android.os.Build
import java.io.File
import java.security.MessageDigest
import java.util.Locale

enum class VerificationFailureReason {
    SHA256_MISMATCH,
    CORRUPT_APK,
    PACKAGE_MISMATCH,
    SIGNATURE_MISMATCH,
    VERSION_DOWNGRADE,
}

class UpdateVerificationException(
    val reason: VerificationFailureReason,
    message: String,
) : Exception(message)

/**
 * Mandatory integrity (SHA-256) and signing-certificate fingerprint verification for
 * downloaded update APKs (Task 11 §2.2 & §5.3).
 *
 * Every failure path deletes the offending file immediately so a tampered or foreign-signed
 * APK is never retained on disk or handed to the system package installer.
 */
object ApkVerifier {
    fun sha256Hex(file: File): String {
        val digest = MessageDigest.getInstance("SHA-256")
        val buffer = ByteArray(64 * 1024)
        file.inputStream().use { input ->
            while (true) {
                val read = input.read(buffer)
                if (read <= 0) break
                digest.update(buffer, 0, read)
            }
        }
        return digest.digest().joinToString("") { "%02x".format(Locale.US, it) }
    }

    /**
     * Enforce SHA-256 match. Immediately deletes [file] on any mismatch.
     */
    fun verifySha256OrDelete(file: File, expectedSha256: String): String {
        val normalizedExpected = expectedSha256.trim().lowercase(Locale.US)
        val actual = try {
            sha256Hex(file)
        } catch (exc: Exception) {
            file.delete()
            throw UpdateVerificationException(
                VerificationFailureReason.SHA256_MISMATCH,
                "Failed to hash downloaded APK: ${exc.message}",
            )
        }
        if (actual != normalizedExpected) {
            file.delete()
            throw UpdateVerificationException(
                VerificationFailureReason.SHA256_MISMATCH,
                "SHA-256 mismatch (expected ${normalizedExpected.take(12)}…, got ${actual.take(12)}…); deleted file",
            )
        }
        return actual
    }

    /**
     * Pure JVM-testable certificate match check supporting single-signer v3 rotation lineage.
     */
    fun signersMatch(
        archiveCurrent: Set<String>,
        archiveHistory: Set<String>,
        installedCurrent: Set<String>,
    ): Boolean {
        if (archiveCurrent.isEmpty() || installedCurrent.isEmpty()) return false
        if (archiveCurrent == installedCurrent) return true
        return archiveCurrent.size == 1 &&
            installedCurrent.size == 1 &&
            archiveHistory.containsAll(installedCurrent)
    }

    /**
     * Verify package name, monotonic versionCode, and signing certificate fingerprint
     * against the currently installed app. Deletes [apkFile] immediately on any failure.
     */
    fun verifyArchiveCompatibilityOrDelete(context: Context, apkFile: File): Long {
        val pm = context.packageManager
        val archive = readArchiveInfo(pm, apkFile)
        if (archive == null) {
            apkFile.delete()
            throw UpdateVerificationException(
                VerificationFailureReason.CORRUPT_APK,
                "Downloaded file is not a valid Android APK archive",
            )
        }
        if (archive.packageName != context.packageName) {
            apkFile.delete()
            throw UpdateVerificationException(
                VerificationFailureReason.PACKAGE_MISMATCH,
                "APK package (${archive.packageName}) does not match installed app (${context.packageName})",
            )
        }
        val installed = readInstalledInfo(pm, context.packageName)
        val installedCode = versionCodeOf(installed)
        val archiveCode = versionCodeOf(archive)
        if (archiveCode <= installedCode) {
            apkFile.delete()
            throw UpdateVerificationException(
                VerificationFailureReason.VERSION_DOWNGRADE,
                "APK versionCode ($archiveCode) is not newer than installed ($installedCode)",
            )
        }
        val archiveSigners = extractSigners(archive)
        val installedSigners = extractSigners(installed)
        if (archiveSigners == null ||
            installedSigners == null ||
            !signersMatch(archiveSigners.first, archiveSigners.second, installedSigners.first)
        ) {
            apkFile.delete()
            throw UpdateVerificationException(
                VerificationFailureReason.SIGNATURE_MISMATCH,
                "APK signing certificate does not match the installed app signature",
            )
        }
        return archiveCode
    }

    fun installedVersionCode(context: Context): Long {
        val info = context.packageManager.getPackageInfo(context.packageName, 0)
        return versionCodeOf(info)
    }

    fun installedVersionName(context: Context): String {
        val info = context.packageManager.getPackageInfo(context.packageName, 0)
        return info.versionName ?: "0.0.0"
    }

    private fun versionCodeOf(info: PackageInfo): Long =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            info.longVersionCode
        } else {
            @Suppress("DEPRECATION")
            info.versionCode.toLong()
        }

    private fun readArchiveInfo(pm: PackageManager, apkFile: File): PackageInfo? {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            val info = pm.getPackageArchiveInfo(apkFile.absolutePath, PackageManager.GET_SIGNING_CERTIFICATES)
            if (info?.signingInfo != null) return info
        }
        @Suppress("DEPRECATION")
        return pm.getPackageArchiveInfo(apkFile.absolutePath, PackageManager.GET_SIGNATURES)
    }

    private fun readInstalledInfo(pm: PackageManager, packageName: String): PackageInfo =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            pm.getPackageInfo(packageName, PackageManager.GET_SIGNING_CERTIFICATES)
        } else {
            @Suppress("DEPRECATION")
            pm.getPackageInfo(packageName, PackageManager.GET_SIGNATURES)
        }

    private fun extractSigners(info: PackageInfo): Pair<Set<String>, Set<String>>? {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            info.signingInfo?.let { signing ->
                val current = signing.apkContentsSigners.map(::fingerprint).toSet()
                val history = if (signing.hasMultipleSigners()) {
                    current
                } else {
                    signing.signingCertificateHistory.map(::fingerprint).toSet() + current
                }
                return current to history
            }
        }
        @Suppress("DEPRECATION")
        val legacy = info.signatures?.map(::fingerprint)?.toSet() ?: return null
        return legacy to legacy
    }

    private fun fingerprint(signature: Signature): String {
        val bytes = MessageDigest.getInstance("SHA-256").digest(signature.toByteArray())
        return bytes.joinToString("") { "%02x".format(Locale.US, it) }
    }
}
