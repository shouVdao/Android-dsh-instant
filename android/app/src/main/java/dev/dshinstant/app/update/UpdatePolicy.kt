package dev.dshinstant.app.update

/**
 * Policy & scheduling rules for GitHub Release self-update checks (Task 11 §2.2).
 */
object UpdatePolicy {
    /** Fixed official GitHub Release HTTPS metadata URL. */
    const val OFFICIAL_LATEST_JSON_URL =
        "https://github.com/shouVdao/Android-dsh-instant/releases/latest/download/latest.json"

    /** Minimum interval between automatic startup checks after a successful check (24 hours). */
    const val AUTO_CHECK_INTERVAL_MS = 24L * 60 * 60 * 1000

    /** Minimum retry interval after a failed automatic startup check (4 hours). */
    const val AUTO_CHECK_FAILURE_BACKOFF_MS = 4L * 60 * 60 * 1000

    /** Delay after cold start before running the optional background update check. */
    const val STARTUP_CHECK_DELAY_MS = 6_000L

    /** Maximum accepted size for `latest.json` to bound memory use. */
    const val MAX_MANIFEST_BYTES = 256 * 1024

    /**
     * Decide whether [candidate] is a valid upgrade over the installed build.
     *
     * Requires a strictly higher `versionCode` (Android rejects equal/lower versionCode
     * as a downgrade) AND either a strictly newer SemVer or equal SemVer with higher code.
     */
    fun isUpgrade(
        installedVersionName: String,
        installedVersionCode: Long,
        candidate: ReleaseMetadata,
    ): Boolean {
        if (candidate.versionCode <= installedVersionCode) return false
        val currentSemver = SemverVersion.parse(installedVersionName) ?: return true
        val candidateSemver = SemverVersion.parse(candidate.version) ?: return false
        return candidateSemver >= currentSemver
    }

    /**
     * Evaluate a parsed [candidate] against the installed build and device Android API level.
     */
    fun evaluate(
        installedVersionName: String,
        installedVersionCode: Long,
        currentApiLevel: Int,
        candidate: ReleaseMetadata,
    ): UpdateCheckResult {
        if (!isUpgrade(installedVersionName, installedVersionCode, candidate)) {
            return UpdateCheckResult.UpToDate(installedVersionName, installedVersionCode)
        }
        if (currentApiLevel < candidate.minAndroidApi) {
            return UpdateCheckResult.IncompatibleApi(candidate, currentApiLevel)
        }
        return UpdateCheckResult.UpdateAvailable(candidate)
    }

    /**
     * Whether an automatic startup check should fire now. Clock rollback is treated as due.
     */
    fun shouldAutoCheck(
        autoCheckEnabled: Boolean,
        nowMs: Long,
        lastCheckMs: Long,
        lastCheckSucceeded: Boolean,
    ): Boolean {
        if (!autoCheckEnabled) return false
        if (lastCheckMs <= 0L || nowMs < lastCheckMs) return true
        val interval = if (lastCheckSucceeded) AUTO_CHECK_INTERVAL_MS else AUTO_CHECK_FAILURE_BACKOFF_MS
        return (nowMs - lastCheckMs) >= interval
    }
}
