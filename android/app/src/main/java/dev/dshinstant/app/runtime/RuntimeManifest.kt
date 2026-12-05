package dev.dshinstant.app.runtime

import org.json.JSONException
import org.json.JSONObject
import java.io.File

/**
 * Reads the `runtime-manifest.json` that `runtime-builder/pack-dsh.mjs` writes
 * into every archive and validates it before anything is committed.
 *
 * The manifest is the install's trust anchor: [treeSha256] covers the sorted
 * {@code name \0 size \0 sha256 \n} lines of every entry, and [files] pins the
 * key files that are checked individually, so a truncated or half-written
 * archive is rejected instead of booted.
 */
internal object RuntimeManifest {
    /** File name inside the archive root. */
    const val FILE_NAME = "runtime-manifest.json"

    /** The only manifest schema this shell understands. */
    const val SUPPORTED_MANIFEST_VERSION = 1

    /** Entries that must be present for the runtime to boot at all. */
    val REQUIRED_FILES: List<String> = listOf(
        "package.json",
        "pnpm.mjs",
        "android/host-bootstrap.mjs",
        "android/preload.mjs",
        "node_modules/@deepseek-ai/dsh/package.json",
    )

    /** One entry of the manifest's `files` map. */
    data class FileRecord(val sha256: String, val bytes: Long)

    /**
     * A parsed manifest.
     * @property manifestVersion schema version, must equal [SUPPORTED_MANIFEST_VERSION].
     * @property dshVersion version of `@deepseek-ai/dsh` the tree was resolved for.
     * @property nodeVersion version of the Android Node build the tree expects.
     * @property pnpmVersion version of the bundled standalone pnpm.
     * @property abi Android ABI the archive targets, for example `arm64-v8a`.
     * @property destPlatform npm platform the tree was installed for (`android`).
     * @property destCpu npm cpu the tree was installed for (`arm64`).
     * @property buildTimestamp ISO-8601 build time, informational only.
     * @property treeSha256 digest over every entry of the archive.
     * @property files key files with their expected digest and size.
     */
    data class Manifest(
        val manifestVersion: Int,
        val dshVersion: String,
        val nodeVersion: String,
        val pnpmVersion: String?,
        val abi: String,
        val destPlatform: String?,
        val destCpu: String?,
        val buildTimestamp: String?,
        val treeSha256: String,
        val files: Map<String, FileRecord>,
    )

    /**
     * Parse and validate a manifest.
     * @param json raw manifest text.
     * @returns the parsed manifest.
     * @throws IllegalArgumentException when a required field is missing or malformed.
     */
    fun parse(json: String): Manifest {
        val root = try {
            JSONObject(json)
        } catch (exception: JSONException) {
            throw IllegalArgumentException("manifest is not valid JSON", exception)
        }
        val version = root.optInt("manifestVersion", -1)
        require(version == SUPPORTED_MANIFEST_VERSION) { "unsupported manifest version $version" }
        val dshVersion = root.requiredText("dshVersion")
        val nodeVersion = root.requiredText("nodeVersion")
        val abi = root.requiredText("abi")
        val treeSha256 = root.requiredText("sha256")
        require(SHA256_PATTERN.matches(treeSha256)) { "manifest sha256 is not a hex digest" }

        val filesJson = root.optJSONObject("files") ?: throw IllegalArgumentException("manifest has no files map")
        val files = LinkedHashMap<String, FileRecord>()
        for (name in filesJson.keys()) {
            // The builder writes `{sha256, bytes}` records; a bare digest is accepted too so
            // an older manifest (or a hand-edited one) still parses, with the size unknown.
            val value = filesJson.opt(name)
            val digest: String
            val bytes: Long
            when (value) {
                is JSONObject -> {
                    digest = value.requiredText("sha256")
                    bytes = value.optLong("bytes", -1L)
                }

                is String -> {
                    digest = value
                    bytes = -1L
                }

                else -> throw IllegalArgumentException("manifest file $name is not a digest or a record")
            }
            require(SHA256_PATTERN.matches(digest)) { "manifest digest for $name is not a hex digest" }
            require(bytes >= -1L) { "manifest size for $name is negative" }
            files[name] = FileRecord(digest, bytes)
        }
        require(files.isNotEmpty()) { "manifest files map is empty" }
        return Manifest(
            manifestVersion = version,
            dshVersion = dshVersion,
            nodeVersion = nodeVersion,
            pnpmVersion = root.optString("pnpmVersion").takeIf { it.isNotEmpty() },
            abi = abi,
            destPlatform = root.optString("destPlatform").takeIf { it.isNotEmpty() },
            destCpu = root.optString("destCpu").takeIf { it.isNotEmpty() },
            buildTimestamp = root.optString("buildTimestamp").takeIf { it.isNotEmpty() },
            treeSha256 = treeSha256,
            files = files,
        )
    }

    /** Read and validate the manifest inside an extracted tree. */
    fun read(file: File): Manifest = parse(file.readText(Charsets.UTF_8))

    /** Key files this manifest is missing, so the caller can fail with one readable message. */
    fun missingKeyFiles(manifest: Manifest): List<String> = REQUIRED_FILES.filterNot { manifest.files.containsKey(it) }

    /** 64 lowercase or uppercase hex characters. */
    private val SHA256_PATTERN = Regex("^[0-9a-fA-F]{64}$")

    private fun JSONObject.requiredText(key: String): String {
        val value = optString(key)
        if (value.isEmpty()) throw IllegalArgumentException("manifest is missing $key")
        return value
    }
}
