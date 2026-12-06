package dev.dshinstant.app.security

import android.content.pm.PackageManager
import android.os.Build
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.net.URI
import java.nio.charset.StandardCharsets

/**
 * Authoritative external URI, content-provider, bounded-import, and path-normalization policy
 * for the entire Android app (Task 05 §2.3, eliminating dsh go audit A-01, A-02, A-06, A-07–A-09).
 *
 * Every external entry point — WebView file picker results, share intents, deep links, and
 * path-prefix boundary checks — must validate through this object (fail-closed).
 */
object SafeUriPolicy {
    /** Hard default upper bound for streaming external file imports (16 MiB) to prevent OOM crashes. */
    const val DEFAULT_MAX_IMPORT_BYTES: Long = 16L * 1024L * 1024L

    /** Maximum raw URI length accepted before failing closed. */
    private const val MAX_URI_LENGTH: Int = 4096

    /** Maximum iterative percent-decoding passes when normalizing paths. */
    private const val MAX_DECODE_PASSES: Int = 4

    /** Buffer size used by [readBounded]. */
    private const val STREAM_CHUNK_BYTES: Int = 8192

    /** Resolves a `content://` authority to its owning Android application package name, or null. */
    fun interface ContentProviderResolver {
        fun resolvePackageName(authority: String): String?
    }

    /** Outcome of [validateExternalContentUri]. */
    sealed interface UriDecision {
        /** URI passed all checks and resolved to a third-party provider [providerPackage]. */
        data class Allowed(val uriString: String, val providerPackage: String) : UriDecision

        /** URI was refused; [reason] is a safe diagnostic string without sensitive payloads. */
        data class Rejected(val reason: String) : UriDecision
    }

    /** Thrown by [readBounded] as soon as an untrusted stream exceeds [maxBytes]. */
    class ImportTooLargeException(val maxBytes: Long) :
        IOException("imported content exceeds the maximum allowed size of $maxBytes bytes")

    /**
     * Production [ContentProviderResolver] backed by [PackageManager.resolveContentProvider].
     */
    fun androidResolver(packageManager: PackageManager): ContentProviderResolver =
        ContentProviderResolver { authority ->
            val info = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                packageManager.resolveContentProvider(authority, PackageManager.ComponentInfoFlags.of(0L))
            } else {
                @Suppress("DEPRECATION")
                packageManager.resolveContentProvider(authority, 0)
            }
            info?.packageName
        }

    /**
     * Validate an external Intent / share / file-chooser / deep-link URI (fail-closed).
     *
     * Rules:
     * 1. Strictly forbids `file://` URIs and any scheme other than `content://`.
     * 2. Refuses blank authority, authority containing `@` (raw or percent-decoded), non-null
     *    `userInfo`, `;` multi-authority delimiters, whitespace, or control characters.
     * 3. Refuses any authority matching [ownPackageName] or starting with `<ownPackageName>.`.
     * 4. Resolves the authority via [resolver]; if resolution returns null -> REFUSED (fail-closed).
     * 5. Refuses if the resolved provider package equals [ownPackageName] (prevents tricking the
     *    app into reading its own `.env`, credentials, or session files).
     */
    fun validateExternalContentUri(
        rawUri: String?,
        ownPackageName: String,
        resolver: ContentProviderResolver,
    ): UriDecision {
        if (ownPackageName.isBlank()) {
            return UriDecision.Rejected("own package name is blank")
        }
        val trimmed = rawUri?.trim().orEmpty()
        if (trimmed.isEmpty()) {
            return UriDecision.Rejected("URI is empty")
        }
        if (trimmed.length > MAX_URI_LENGTH) {
            return UriDecision.Rejected("URI exceeds maximum allowed length")
        }
        if (containsControlOrNull(trimmed)) {
            return UriDecision.Rejected("URI contains illegal control characters")
        }

        val schemeEnd = trimmed.indexOf(':')
        if (schemeEnd <= 0) {
            return UriDecision.Rejected("URI has no scheme")
        }
        val scheme = trimmed.substring(0, schemeEnd).lowercase()
        if (scheme == "file") {
            return UriDecision.Rejected("file:// URIs are forbidden")
        }
        if (scheme != "content") {
            return UriDecision.Rejected("unsupported URI scheme: $scheme")
        }
        if (!trimmed.startsWith("content://", ignoreCase = true)) {
            return UriDecision.Rejected("content URI must include an authority")
        }

        val afterScheme = trimmed.substring("content://".length)
        val authorityEnd = afterScheme.indexOfFirst { it == '/' || it == '?' || it == '#' }
        val rawAuthority = if (authorityEnd >= 0) afterScheme.substring(0, authorityEnd) else afterScheme
        if (rawAuthority.isEmpty()) {
            return UriDecision.Rejected("content URI has an empty authority")
        }

        // Reject `@`, `;`, backslashes, or whitespace in both raw and decoded forms before
        // Android's ContentResolver can strip a `0@` user-id prefix or parse multi-authority tricks.
        if (rawAuthority.contains('@') || rawAuthority.contains(';') || rawAuthority.contains('\\') ||
            rawAuthority.any { it.isWhitespace() }
        ) {
            return UriDecision.Rejected("content URI authority contains forbidden characters")
        }
        val decodedAuthority = decodePercentStrict(rawAuthority)
            ?: return UriDecision.Rejected("content URI authority has malformed percent-encoding")
        if (decodedAuthority != rawAuthority || decodedAuthority.contains('@') || decodedAuthority.contains(';') ||
            decodedAuthority.contains('/') || decodedAuthority.contains('\\') || containsControlOrNull(decodedAuthority)
        ) {
            return UriDecision.Rejected("content URI authority must be plain without userinfo or encoding tricks")
        }

        val parsed = try {
            URI(trimmed)
        } catch (_: Exception) {
            return UriDecision.Rejected("URI could not be parsed")
        }
        if (parsed.rawUserInfo != null || parsed.userInfo != null) {
            return UriDecision.Rejected("content URI must not contain userInfo")
        }
        val parsedAuthority = parsed.rawAuthority
        if (parsedAuthority.isNullOrEmpty() || parsedAuthority != rawAuthority) {
            return UriDecision.Rejected("content URI authority mismatch")
        }

        // Reject any authority belonging to our own package name namespace up front.
        val lowerAuthority = rawAuthority.lowercase()
        val lowerOwn = ownPackageName.lowercase()
        if (lowerAuthority == lowerOwn || lowerAuthority.startsWith("$lowerOwn.")) {
            return UriDecision.Rejected("content URI targets this app's own authority prefix")
        }

        // Fail-closed provider resolution: unknown/unresolvable providers are always rejected.
        val resolvedPackage = try {
            resolver.resolvePackageName(rawAuthority)
        } catch (_: Exception) {
            null
        }?.takeIf { it.isNotBlank() }
            ?: return UriDecision.Rejected("content provider could not be resolved")
        if (resolvedPackage.equals(ownPackageName, ignoreCase = true)) {
            return UriDecision.Rejected("content URI resolves to this app's own provider")
        }

        return UriDecision.Allowed(trimmed, resolvedPackage)
    }

    /**
     * Fully normalize a URL/filesystem-style path by iteratively percent-decoding (rejecting
     * malformed percent-escapes, NUL bytes, and control characters), unifying `\` to `/`, and
     * resolving `.` and `..` segments.
     *
     * Returns `null` if the input is malformed or attempts encoding tricks (fail-closed).
     */
    fun normalizePath(rawPath: String?): String? {
        if (rawPath.isNullOrEmpty()) return null
        if (containsControlOrNull(rawPath)) return null

        var decoded: String = rawPath
        for (pass in 0 until MAX_DECODE_PASSES) {
            if (!decoded.contains('%')) break
            val next = decodePercentStrict(decoded) ?: return null
            if (containsControlOrNull(next)) return null
            if (next == decoded) break
            decoded = next
        }
        // Reject deeply nested percent-encoding (e.g. >4 layers of %2525...).
        if (PERCENT_HEX_PATTERN.containsMatchIn(decoded)) return null

        val unified = decoded.replace('\\', '/')
        val segments = ArrayDeque<String>()
        for (segment in unified.split('/')) {
            when (segment) {
                "", "." -> continue
                ".." -> if (segments.isNotEmpty()) segments.removeLast()
                else -> segments.addLast(segment)
            }
        }
        return "/" + segments.joinToString("/")
    }

    /**
     * Check whether [rawPath] stays within [allowedPrefix] AFTER fully normalizing both paths.
     *
     * Examples:
     * - `isPathUnderPrefix("/api/../internal/secret", "/api")` -> `false`
     * - `isPathUnderPrefix("/api/%2e%2e/secret", "/api")` -> `false`
     * - `isPathUnderPrefix("/api-other/foo", "/api")` -> `false`
     * - `isPathUnderPrefix("/api/session/list", "/api")` -> `true`
     */
    fun isPathUnderPrefix(rawPath: String?, allowedPrefix: String): Boolean {
        val normalizedPath = normalizePath(rawPath) ?: return false
        val normalizedPrefix = normalizePath(allowedPrefix) ?: return false
        if (normalizedPrefix == "/") {
            return normalizedPath.startsWith("/")
        }
        return normalizedPath == normalizedPrefix || normalizedPath.startsWith("$normalizedPrefix/")
    }

    /**
     * Stream-read an untrusted [InputStream] with a hard byte ceiling [maxBytes].
     * Stops immediately and throws [ImportTooLargeException] if the stream exceeds [maxBytes].
     */
    @Throws(IOException::class)
    fun readBounded(input: InputStream, maxBytes: Long = DEFAULT_MAX_IMPORT_BYTES): ByteArray {
        require(maxBytes > 0L) { "maxBytes must be positive" }
        val output = ByteArrayOutputStream()
        val buffer = ByteArray(STREAM_CHUNK_BYTES)
        var total = 0L
        while (true) {
            val read = input.read(buffer)
            if (read < 0) break
            if (read == 0) continue
            total += read.toLong()
            if (total > maxBytes) {
                throw ImportTooLargeException(maxBytes)
            }
            output.write(buffer, 0, read)
        }
        return output.toByteArray()
    }

    private val PERCENT_HEX_PATTERN = Regex("%[0-9a-fA-F]{2}")

    private fun containsControlOrNull(text: String): Boolean =
        text.any { ch -> ch == '\u0000' || ch.code < 0x20 || ch.code == 0x7F }

    /**
     * Strict RFC 3986 percent-decoder that rejects incomplete or non-hex `%` sequences
     * (never silently passes through malformed escapes).
     */
    private fun decodePercentStrict(input: String): String? {
        if (!input.contains('%')) return input
        val bytes = ByteArrayOutputStream(input.length)
        var index = 0
        while (index < input.length) {
            val ch = input[index]
            if (ch == '%') {
                if (index + 2 >= input.length) return null
                val hi = Character.digit(input[index + 1], 16)
                val lo = Character.digit(input[index + 2], 16)
                if (hi < 0 || lo < 0) return null
                bytes.write((hi shl 4) or lo)
                index += 3
            } else {
                val utf8 = ch.toString().toByteArray(StandardCharsets.UTF_8)
                bytes.write(utf8)
                index += 1
            }
        }
        return String(bytes.toByteArray(), StandardCharsets.UTF_8)
    }
}
