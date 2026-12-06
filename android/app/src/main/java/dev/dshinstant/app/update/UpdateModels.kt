package dev.dshinstant.app.update

import org.json.JSONObject
import java.net.URI
import java.util.Locale

/**
 * Release metadata parsed from GitHub Release `latest.json` (Task 11 §2.2).
 */
data class ReleaseMetadata(
    val version: String,
    val versionCode: Long,
    val sha256: String,
    val apkUrl: String,
    val releaseNotes: String,
    val minAndroidApi: Int,
    val abi: String,
    val sizeBytes: Long? = null,
)

/**
 * Semantic version (`major.minor.patch[-pre]`) with SemVer 2.0.0 ordering:
 * pre-release versions sort strictly below the corresponding stable release.
 */
data class SemverVersion(
    val major: Int,
    val minor: Int,
    val patch: Int,
    val preRelease: List<String> = emptyList(),
) : Comparable<SemverVersion> {
    override fun compareTo(other: SemverVersion): Int {
        if (major != other.major) return major.compareTo(other.major)
        if (minor != other.minor) return minor.compareTo(other.minor)
        if (patch != other.patch) return patch.compareTo(other.patch)
        if (preRelease.isEmpty() && other.preRelease.isEmpty()) return 0
        if (preRelease.isEmpty()) return 1
        if (other.preRelease.isEmpty()) return -1
        val limit = minOf(preRelease.size, other.preRelease.size)
        for (index in 0 until limit) {
            val left = preRelease[index]
            val right = other.preRelease[index]
            if (left == right) continue
            val leftNum = left.toLongOrNull()
            val rightNum = right.toLongOrNull()
            return when {
                leftNum != null && rightNum != null -> leftNum.compareTo(rightNum)
                leftNum != null -> -1
                rightNum != null -> 1
                else -> left.compareTo(right)
            }
        }
        return preRelease.size.compareTo(other.preRelease.size)
    }

    companion object {
        private val PATTERN = Regex("""^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$""")

        fun parse(raw: String): SemverVersion? {
            val match = PATTERN.matchEntire(raw.trim()) ?: return null
            val major = match.groupValues[1].toIntOrNull() ?: return null
            val minor = match.groupValues[2].toIntOrNull() ?: return null
            val patch = match.groupValues[3].toIntOrNull() ?: return null
            val pre = match.groupValues[4].takeIf { it.isNotEmpty() }?.split('.') ?: emptyList()
            return SemverVersion(major, minor, patch, pre)
        }
    }
}

sealed class UpdateCheckResult {
    data class UpToDate(val currentVersion: String, val currentVersionCode: Long) : UpdateCheckResult()
    data class UpdateAvailable(val release: ReleaseMetadata) : UpdateCheckResult()
    data class IncompatibleApi(val release: ReleaseMetadata, val currentApi: Int) : UpdateCheckResult()
    data class Error(val message: String) : UpdateCheckResult()
}

/**
 * Strict parser and validator for `latest.json`.
 *
 * Security invariants:
 * - `sha256` MUST be a 64-character hex string; missing or malformed checksums are rejected.
 * - `apkUrl` MUST use `https://` with no embedded credentials (`http://127.0.0.1` / `localhost`
 *   is permitted only when [allowLoopbackHttp] is explicitly enabled for local verification).
 */
object UpdateManifestParser {
    private val SHA256_REGEX = Regex("^[0-9a-fA-F]{64}$")

    fun validateUrl(rawUrl: String, allowLoopbackHttp: Boolean = false): String {
        val trimmed = rawUrl.trim()
        require(trimmed.isNotEmpty()) { "URL must not be empty" }
        val uri = try {
            URI(trimmed)
        } catch (exc: Exception) {
            throw IllegalArgumentException("Malformed URL: $trimmed", exc)
        }
        val scheme = uri.scheme?.lowercase(Locale.US)
        require(uri.rawUserInfo.isNullOrEmpty()) { "URL must not contain credentials" }
        val host = uri.host?.lowercase(Locale.US)
        require(!host.isNullOrEmpty()) { "URL must contain a host" }
        if (scheme == "https") return trimmed
        if (allowLoopbackHttp && scheme == "http" && (host == "127.0.0.1" || host == "localhost")) {
            return trimmed
        }
        throw IllegalArgumentException("Update URL must use https:// (got $scheme://$host)")
    }

    fun parse(
        jsonText: String,
        targetAbi: String = "arm64-v8a",
        allowLoopbackHttp: Boolean = false,
    ): ReleaseMetadata {
        val root = JSONObject(jsonText)
        val version = root.optString("version", "").trim()
        require(SemverVersion.parse(version) != null) { "Invalid release version: '$version'" }

        val versionCode = root.optLong("versionCode", -1L)
        require(versionCode > 0L) { "Release versionCode must be positive" }

        val minAndroidApi = root.optInt("minAndroidApi", 29)
        require(minAndroidApi in 1..99) { "Invalid minAndroidApi: $minAndroidApi" }

        val releaseNotes = root.optString("releaseNotes", "")

        // Support optional per-ABI `assets` map with fallback to top-level `apkUrl` / `sha256`.
        val abiObj = root.optJSONObject("assets")?.optJSONObject(targetAbi)
        val rawUrl = (abiObj?.optString("apkUrl", "")?.takeIf { it.isNotBlank() }
            ?: root.optString("apkUrl", "")).trim()
        val rawSha = (abiObj?.optString("sha256", "")?.takeIf { it.isNotBlank() }
            ?: root.optString("sha256", "")).trim()
        val sizeVal = abiObj?.optLong("sizeBytes", -1L)?.takeIf { it > 0L }
            ?: root.optLong("sizeBytes", -1L).takeIf { it > 0L }

        val validUrl = validateUrl(rawUrl, allowLoopbackHttp = allowLoopbackHttp)
        require(SHA256_REGEX.matches(rawSha)) {
            "Release metadata is missing a valid 64-hex SHA-256 digest"
        }

        return ReleaseMetadata(
            version = version,
            versionCode = versionCode,
            sha256 = rawSha.lowercase(Locale.US),
            apkUrl = validUrl,
            releaseNotes = releaseNotes,
            minAndroidApi = minAndroidApi,
            abi = targetAbi,
            sizeBytes = sizeVal,
        )
    }
}
