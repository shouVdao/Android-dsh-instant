package dev.dshinstant.app.update

import android.content.Context
import android.os.Build
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL

/**
 * Coordinates GitHub Release update checking, streaming download to private cache,
 * mandatory SHA-256 + signing-certificate verification, and preference persistence.
 */
class UpdateManager(
    private val context: Context,
) {
    private val prefs by lazy {
        context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
    }

    var autoCheckEnabled: Boolean
        get() = prefs.getBoolean(KEY_AUTO_CHECK, true)
        set(value) {
            prefs.edit().putBoolean(KEY_AUTO_CHECK, value).apply()
        }

    fun shouldRunStartupCheck(nowMs: Long = System.currentTimeMillis()): Boolean =
        UpdatePolicy.shouldAutoCheck(
            autoCheckEnabled = autoCheckEnabled,
            nowMs = nowMs,
            lastCheckMs = prefs.getLong(KEY_LAST_CHECK_MS, 0L),
            lastCheckSucceeded = prefs.getBoolean(KEY_LAST_CHECK_OK, false),
        )

    fun recordCheckOutcome(succeeded: Boolean, nowMs: Long = System.currentTimeMillis()) {
        prefs.edit()
            .putLong(KEY_LAST_CHECK_MS, nowMs)
            .putBoolean(KEY_LAST_CHECK_OK, succeeded)
            .apply()
    }

    fun installedAbi(): String {
        val libDir = context.applicationInfo.nativeLibraryDir
        val leaf = libDir?.let { File(it).name }
        return when (leaf) {
            "arm64", "arm64-v8a" -> "arm64-v8a"
            "x86_64" -> "x86_64"
            else -> Build.SUPPORTED_ABIS.firstOrNull() ?: "arm64-v8a"
        }
    }

    /**
     * Fetch and parse `latest.json` from [feedUrl] (defaults to the fixed official HTTPS URL).
     * Runs synchronously; call off the main thread.
     */
    fun checkForUpdate(
        feedUrl: String = UpdatePolicy.OFFICIAL_LATEST_JSON_URL,
        allowLoopbackHttp: Boolean = false,
    ): UpdateCheckResult {
        return try {
            val validatedFeed = UpdateManifestParser.validateUrl(feedUrl, allowLoopbackHttp = allowLoopbackHttp)
            val jsonText = fetchText(validatedFeed, allowLoopbackHttp)
            val release = UpdateManifestParser.parse(
                jsonText = jsonText,
                targetAbi = installedAbi(),
                allowLoopbackHttp = allowLoopbackHttp,
            )
            recordCheckOutcome(true)
            UpdatePolicy.evaluate(
                installedVersionName = ApkVerifier.installedVersionName(context),
                installedVersionCode = ApkVerifier.installedVersionCode(context),
                currentApiLevel = Build.VERSION.SDK_INT,
                candidate = release,
            )
        } catch (exc: Exception) {
            recordCheckOutcome(false)
            UpdateCheckResult.Error(exc.message ?: "Failed to check updates")
        }
    }

    /**
     * Download the release APK to `cacheDir/updates/`, enforce SHA-256 + signing certificate
     * verification (deleting corrupted/mismatched files immediately), and return the verified APK.
     */
    fun downloadAndVerify(
        release: ReleaseMetadata,
        allowLoopbackHttp: Boolean = false,
        onProgress: (downloadedBytes: Long, totalBytes: Long) -> Unit = { _, _ -> },
    ): File {
        val validUrl = UpdateManifestParser.validateUrl(release.apkUrl, allowLoopbackHttp = allowLoopbackHttp)
        val updatesDir = UpdateFileProvider.updatesDir(context)
        if (!updatesDir.isDirectory && !updatesDir.mkdirs()) {
            throw IOException("Cannot create update cache directory")
        }
        val safeVersion = release.version.replace(Regex("[^A-Za-z0-9._-]"), "_")
        val fileName = "android-dsh-instant-${safeVersion}-${release.versionCode}.apk"
        require(UpdateFileProvider.isSafeApkFileName(fileName)) { "Unsafe APK filename: $fileName" }

        val partFile = File(updatesDir, "$fileName.part")
        val finalFile = File(updatesDir, fileName)
        partFile.delete()
        finalFile.delete()

        try {
            val conn = openSafeConnection(validUrl, allowLoopbackHttp)
            try {
                val status = conn.responseCode
                if (status != HttpURLConnection.HTTP_OK) {
                    throw IOException("Update download failed with HTTP $status")
                }
                val total = conn.contentLengthLong.takeIf { it > 0L } ?: (release.sizeBytes ?: -1L)
                var downloaded = 0L
                val buffer = ByteArray(64 * 1024)
                conn.inputStream.use { input ->
                    partFile.outputStream().use { out ->
                        while (true) {
                            val n = input.read(buffer)
                            if (n <= 0) break
                            out.write(buffer, 0, n)
                            downloaded += n
                            onProgress(downloaded, total)
                        }
                        out.fd.sync()
                    }
                }
            } finally {
                conn.disconnect()
            }

            // 1. Mandatory SHA-256 verification (deletes partFile immediately on mismatch).
            ApkVerifier.verifySha256OrDelete(partFile, release.sha256)

            // 2. Atomic move to final `.apk` name inside updatesDir.
            if (!partFile.renameTo(finalFile)) {
                partFile.delete()
                throw IOException("Failed to commit verified update APK")
            }

            // 3. Mandatory packageName + versionCode + signing-certificate verification.
            ApkVerifier.verifyArchiveCompatibilityOrDelete(context, finalFile)
            return finalFile
        } catch (exc: Exception) {
            partFile.delete()
            finalFile.delete()
            throw exc
        }
    }

    /** Remove leftover partial files and cached APKs older than or equal to the installed build. */
    fun cleanupStaleUpdates() {
        val dir = UpdateFileProvider.updatesDir(context)
        if (!dir.isDirectory) return
        val installedCode = runCatching { ApkVerifier.installedVersionCode(context) }.getOrDefault(0L)
        dir.listFiles()?.forEach { file ->
            if (file.name.endsWith(".part")) {
                file.delete()
            } else if (file.name.endsWith(".apk")) {
                val archive = runCatching {
                    context.packageManager.getPackageArchiveInfo(file.absolutePath, 0)
                }.getOrNull()
                val code = archive?.let {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) it.longVersionCode else @Suppress("DEPRECATION") it.versionCode.toLong()
                } ?: -1L
                if (code <= installedCode) file.delete()
            }
        }
    }

    private fun fetchText(urlString: String, allowLoopbackHttp: Boolean): String {
        val conn = openSafeConnection(urlString, allowLoopbackHttp)
        try {
            val status = conn.responseCode
            if (status != HttpURLConnection.HTTP_OK) {
                throw IOException("Metadata request failed with HTTP $status")
            }
            val out = ByteArrayOutputStream()
            val buf = ByteArray(8 * 1024)
            conn.inputStream.use { input ->
                while (true) {
                    val n = input.read(buf)
                    if (n <= 0) break
                    if (out.size() + n > UpdatePolicy.MAX_MANIFEST_BYTES) {
                        throw IOException("Update metadata exceeds ${UpdatePolicy.MAX_MANIFEST_BYTES} bytes")
                    }
                    out.write(buf, 0, n)
                }
            }
            return out.toString(Charsets.UTF_8.name())
        } finally {
            conn.disconnect()
        }
    }

    private fun openSafeConnection(initialUrl: String, allowLoopbackHttp: Boolean): HttpURLConnection {
        var currentUrl = initialUrl
        for (hop in 0 until MAX_REDIRECTS) {
            UpdateManifestParser.validateUrl(currentUrl, allowLoopbackHttp = allowLoopbackHttp)
            val conn = (URL(currentUrl).openConnection() as HttpURLConnection).apply {
                instanceFollowRedirects = false
                connectTimeout = CONNECT_TIMEOUT_MS
                readTimeout = READ_TIMEOUT_MS
                setRequestProperty("User-Agent", "android-dsh-instant/1")
            }
            val status = conn.responseCode
            if (status in 300..399) {
                val location = conn.getHeaderField("Location")
                conn.disconnect()
                if (location.isNullOrBlank()) throw IOException("Redirect without Location header")
                currentUrl = URL(URL(currentUrl), location).toString()
                continue
            }
            return conn
        }
        throw IOException("Too many redirects while fetching update")
    }

    companion object {
        private const val PREFS_NAME = "dsh_instant_update"
        private const val KEY_AUTO_CHECK = "auto_check_enabled"
        private const val KEY_LAST_CHECK_MS = "last_check_ms"
        private const val KEY_LAST_CHECK_OK = "last_check_ok"
        private const val CONNECT_TIMEOUT_MS = 15_000
        private const val READ_TIMEOUT_MS = 30_000
        private const val MAX_REDIRECTS = 5
    }
}
