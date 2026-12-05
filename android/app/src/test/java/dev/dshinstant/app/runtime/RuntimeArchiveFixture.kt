package dev.dshinstant.app.runtime

import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.security.MessageDigest
import java.util.zip.ZipEntry
import java.util.zip.ZipInputStream
import java.util.zip.ZipOutputStream

/**
 * Builds archives shaped exactly like `runtime-builder/pack-dsh.mjs` writes them:
 * the same required entries, the same `name\0size\0sha256\n` tree digest, and the
 * manifest excluded from its own digest.
 *
 * Unit tests use this instead of the 78.9 MiB real archive, which only exists
 * after a packaging run and lives in the debug asset directory.
 */
internal object RuntimeArchiveFixture {
    /** ABI every fixture archive targets. */
    const val ABI = "arm64-v8a"

    /** Node build version the fixture claims to need. */
    const val NODE_VERSION = "24.23.0"

    /** dsh version the fixture claims to carry. */
    const val DSH_VERSION = "0.2.3-alpha.3"

    /** pnpm version the fixture claims to bundle. */
    const val PNPM_VERSION = "11.28.5"

    /** Entries the fixture always writes, mirroring [RuntimeManifest.REQUIRED_FILES]. */
    val REQUIRED: Map<String, String> = linkedMapOf(
        "package.json" to """{"name":"dsh-spike-stage","private":true,"dependencies":{"@deepseek-ai/dsh":"$DSH_VERSION"}}""" + "\n",
        "pnpm.mjs" to "// standalone pnpm bundle\n",
        "android/preload.mjs" to "// android preload\n",
        "android/host-bootstrap.mjs" to "// host bootstrap\n",
        "node_modules/@deepseek-ai/dsh/package.json" to
            """{"name":"@deepseek-ai/dsh","version":"$DSH_VERSION"}""" + "\n",
    )

    /** Lowercase SHA-256 hex of [data]. */
    fun sha256(data: ByteArray): String = MessageDigest.getInstance("SHA-256")
        .digest(data)
        .joinToString("") { byte -> "%02x".format(byte.toInt() and 0xFF) }

    /** Entry records of an archive, keyed by zip name, without touching the disk. */
    fun entriesOf(archive: ByteArray): Map<String, RuntimeManifest.FileRecord> {
        val entries = LinkedHashMap<String, RuntimeManifest.FileRecord>()
        ZipInputStream(ByteArrayInputStream(archive)).use { zip ->
            while (true) {
                val entry = zip.nextEntry ?: break
                if (entry.isDirectory) {
                    zip.closeEntry()
                    continue
                }
                val data = zip.readBytes()
                entries[entry.name] = RuntimeManifest.FileRecord(sha256(data), data.size.toLong())
                zip.closeEntry()
            }
        }
        return entries
    }

    /** Tree digest with the packer's exact rule: sorted `name\0size\0sha256\n`, manifest skipped. */
    fun treeDigest(files: Map<String, ByteArray>): String {
        val digest = MessageDigest.getInstance("SHA-256")
        files.keys.sorted().forEach { name ->
            if (name == RuntimeManifest.FILE_NAME) return@forEach
            val data = files.getValue(name)
            digest.update("$name\u0000${data.size}\u0000${sha256(data)}\n".toByteArray(Charsets.UTF_8))
        }
        return digest.digest().joinToString("") { byte -> "%02x".format(byte.toInt() and 0xFF) }
    }

    /** The `runtime-manifest.json` document carried by [archive]. */
    fun manifestJson(archive: ByteArray): String {
        ZipInputStream(ByteArrayInputStream(archive)).use { zip ->
            while (true) {
                val entry = zip.nextEntry ?: break
                if (entry.name == RuntimeManifest.FILE_NAME) {
                    return zip.readBytes().toString(Charsets.UTF_8)
                }
                zip.closeEntry()
            }
        }
        throw IllegalArgumentException("archive has no ${RuntimeManifest.FILE_NAME}")
    }

    /**
     * The sidecar `pack-dsh.mjs` writes next to an archive and Gradle packs into
     * `assets/runtime/`, as the shell reads it.
     */
    fun sidecar(archive: ByteArray): ByteArray =
        """{"manifest":${manifestJson(archive)},"artifact":{"path":"dsh-runtime-$ABI.zip"}}"""
            .toByteArray(Charsets.UTF_8)

    /**
     * Build one archive.
     * @param corrupt names whose bytes differ from what the manifest pinned, to test verification.
     * @param extra extra entries (used by the zip-slip tests).
     * @param editManifest mutate the manifest before it is written, to test rejection paths.
     */
    fun build(
        abi: String = ABI,
        nodeVersion: String = NODE_VERSION,
        dshVersion: String = DSH_VERSION,
        corrupt: Set<String> = emptySet(),
        extra: Map<String, ByteArray> = emptyMap(),
        editManifest: ((JSONObject) -> Unit)? = null,
    ): ByteArray {
        val files = LinkedHashMap<String, ByteArray>()
        REQUIRED.forEach { (name, text) -> files[name] = text.toByteArray() }
        files["worker.js"] = "// pnpm worker\n".toByteArray()
        extra.forEach { (name, data) -> files[name] = data }

        val manifest = JSONObject()
            .put("manifestVersion", 1)
            .put("dshVersion", dshVersion)
            .put("nodeVersion", nodeVersion)
            .put("nodeEngineRange", "^24.22.3 || >=26.13.1")
            .put("pnpmVersion", PNPM_VERSION)
            .put("abi", abi)
            .put("destPlatform", "android")
            .put("destCpu", "arm64")
            .put("buildTimestamp", "2026-12-05T00:00:00.000Z")
            .put("sha256", treeDigest(files))
        val pinned = JSONObject()
        REQUIRED.keys.forEach { name ->
            val data = files.getValue(name)
            pinned.put(name, JSONObject().put("sha256", sha256(data)).put("bytes", data.size))
        }
        manifest.put("files", pinned)
        manifest.put("counts", JSONObject().put("files", files.size + 1))
        manifest.put(
            "entry",
            JSONObject()
                .put("bootstrap", "android/host-bootstrap.mjs")
                .put("preload", "android/preload.mjs")
                .put("pnpm", "pnpm.mjs")
                .put("dependencies", "node_modules"),
        )
        editManifest?.invoke(manifest)

        val written = LinkedHashMap<String, ByteArray>()
        files.forEach { (name, data) ->
            written[name] = if (name in corrupt) data + "corrupted".toByteArray() else data
        }

        val archive = ByteArrayOutputStream()
        ZipOutputStream(archive).use { zip ->
            (written.keys + RuntimeManifest.FILE_NAME).sorted().forEach { name ->
                val data = if (name == RuntimeManifest.FILE_NAME) {
                    manifest.toString().toByteArray()
                } else {
                    written.getValue(name)
                }
                val entry = ZipEntry(name)
                entry.time = 0L
                zip.putNextEntry(entry)
                zip.write(data)
                zip.closeEntry()
            }
        }
        return archive.toByteArray()
    }
}
