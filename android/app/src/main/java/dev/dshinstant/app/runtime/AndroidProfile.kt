package dev.dshinstant.app.runtime

import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.io.File
import java.io.IOException

/**
 * Owns the on-device `$DSH_HOME/profiles/android` profile.
 *
 * The Android host boots with `--profile android`, but a profile is not created
 * by `runProfile`: upstream expects `dsh profile add` (or an equivalent
 * launcher step) to have written the manifest and the two YAML files first. On
 * a device there is no such launcher, so this class does it, mirroring
 * `initProfile` from `packages/boot/app-boot/src/profile.ts` byte for byte:
 * a manifest whose `dsh.profile.bundles` lists the stack in load order, an
 * empty user patch layer, and the pnpm workspace settings the hoisted linker
 * needs for out-of-tree plugins.
 *
 * It also owns the safe-mode recovery path (`sanitizeProfile` upstream): stop
 * the host, rename the user patch layer aside, and restore the default bundle
 * list while preserving installed dependencies. A profile that stops parsing
 * is a support case on a phone, so the recovery action has to be local and
 * must never require a working CLI.
 *
 * Nothing here parses the patch YAML on purpose — a broken patch is exactly
 * what recovery must survive — and no file that already exists is overwritten
 * by [ensureInitialized], so re-running it is a no-op on a healthy profile.
 *
 * @param home the host's private `$DSH_HOME` directory (`RuntimePaths.home`).
 */
internal class AndroidProfile(
    private val home: File,
    val profileName: String = PROFILE_NAME,
) {
    /** The profile directory the host boots from. */
    val directory: File = File(home, "profiles/${normalizeProfileName(profileName)}")

    /** Default bundles for this profile (`android` full stack vs `android-client` lean remote stack). */
    val defaultBundles: List<String> = defaultBundlesFor(profileName)

    /** The layer the user (or Plugin Manager) edits; the file recovery backs up. */
    val patchPath: File = File(directory, PATCH_FILENAME)

    /** The profile manifest carrying `dsh.profile.bundles`. */
    val manifestPath: File = File(directory, "package.json")

    /** pnpm settings for the hoisted linker. */
    val workspacePath: File = File(directory, "pnpm-workspace.yaml")

    /** Files created by one [ensureInitialized] call. */
    data class Created(val paths: List<String>)

    /**
     * The outcome of a safe-mode recovery.
     * @property backup the patch backup, or null when there was no patch to move.
     * @property profileDirectory the profile directory that was recovered.
     */
    data class Recovery(val backup: File?, val profileDirectory: File)

    /**
     * Create the profile directory and any missing default file.
     *
     * Existing files are left untouched: an initialized profile is a no-op, and
     * a user-edited manifest or patch layer survives an app update.
     * @return the profile-relative names of the files this call created.
     * @throws IOException when a directory or file cannot be written.
     */
    @Throws(IOException::class)
    fun ensureInitialized(): Created {
        if (!directory.isDirectory && !directory.mkdirs() && !directory.isDirectory) {
            throw IOException("cannot create the android profile directory: ${directory.absolutePath}")
        }
        val created = ArrayList<String>(3)
        if (!manifestPath.exists()) {
            writeText(manifestPath, manifestJson(defaultBundles, profileName))
            created.add("package.json")
        } else if (manifestPath.isFile) {
            // Self-heal profiles left pointing at an ephemeral local HTTP tarball
            // server (e.g. `http://127.0.0.1:8765/...tgz`), which otherwise breaks
            // every subsequent `pnpm add` in Plugin Manager with ECONNREFUSED.
            runCatching { sanitizeEphemeralLoopbackDependencies(manifestPath) }
        }
        if (!patchPath.exists()) {
            writeText(patchPath, PATCH_TEMPLATE)
            created.add(PATCH_FILENAME)
        }
        if (!workspacePath.exists()) {
            writeText(workspacePath, WORKSPACE_TEMPLATE)
            created.add("pnpm-workspace.yaml")
        }
        return Created(created)
    }

    /**
     * Recover a profile the host can no longer boot.
     *
     * Mirrors `sanitizeProfile`: the patch layer is renamed to
     * `cordis.patch.yml.bak-<unix-ms>` (an ordinal is appended on collision) and
     * the manifest keeps its dependencies while `dsh.profile.bundles` returns to
     * [DEFAULT_BUNDLES]. Patches are never parsed, so recovery works precisely
     * when the YAML is the problem. A missing patch yields a null backup; a
     * malformed manifest throws after the rename and after the default patch is
     * restored, so a retry starts from a valid patch layer.
     *
     * Unlike upstream, a default patch layer is written when the rename left
     * none: the very next host launch loads the profile, and a profile without
     * its patch layer is not the shape [ensureInitialized] produces.
     * @return the backup path (if any) and the recovered profile directory.
     * @throws IOException when the rename, the manifest rewrite, or the default
     *   patch write fails.
     */
    @Throws(IOException::class)
    fun recover(): Recovery {
        val backup = if (patchPath.exists()) {
            val base = File(directory, "$PATCH_FILENAME.bak-${System.currentTimeMillis()}")
            var candidate = base
            var ordinal = 0
            while (candidate.exists()) {
                candidate = File(directory, "${base.name}-${++ordinal}")
            }
            if (!patchPath.renameTo(candidate)) {
                throw IOException("cannot move the profile patch to ${candidate.name}")
            }
            candidate
        } else {
            null
        }
        // Restore the layer before touching the manifest: a manifest that fails
        // to parse must still leave a profile whose patch layer is valid, or the
        // next boot reports a YAML error instead of the real manifest problem.
        if (!patchPath.exists()) {
            writeText(patchPath, PATCH_TEMPLATE)
        }
        if (manifestPath.isFile) {
            rewriteBundleList(manifestPath, defaultBundles)
        }
        return Recovery(backup, directory)
    }

    /**
     * Replace `dsh.profile.bundles` in an existing manifest, keeping every other
     * field and the installed dependency list.
     * @param file the manifest to rewrite in place.
     * @param bundles the ordered bundle list to write.
     * @throws IOException when the manifest is unreadable, not an object, or not
     *   writable.
     */
    @Throws(IOException::class)
    private fun rewriteBundleList(file: File, bundles: List<String>) {
        val text = try {
            file.readText(Charsets.UTF_8)
        } catch (exception: IOException) {
            throw IOException("cannot read the profile manifest: ${exception.message}", exception)
        }
        val manifest = try {
            JSONObject(text)
        } catch (exception: JSONException) {
            throw IOException("the profile manifest is not valid JSON: ${exception.message}", exception)
        }
        val dsh = manifest.optJSONObject("dsh") ?: JSONObject().also { manifest.put("dsh", it) }
        val profile = dsh.optJSONObject("profile") ?: JSONObject().also { dsh.put("profile", it) }
        val array = JSONArray()
        for (bundle in bundles) array.put(bundle)
        profile.put("bundles", array)
        val removed = stripEphemeralLoopbackDependencies(manifest)
        writeText(file, manifest.toString(2) + "\n")
        if (removed.isNotEmpty()) {
            File(directory, "pnpm-lock.yaml").delete()
        }
    }

    /**
     * Remove any ephemeral `http(s)://localhost` / `127.0.0.1` / `[::1]`
     * dependency entries from an existing profile manifest and clear any stale
     * `pnpm-lock.yaml` so Plugin Manager installs stay functional.
     *
     * Leaves the manifest untouched when no ephemeral loopback dependency is
     * present.
     *
     * @return the dependency names removed (empty when no rewrite occurred).
     */
    @Throws(IOException::class)
    fun sanitizeEphemeralLoopbackDependencies(file: File = manifestPath): List<String> {
        val text = file.readText(Charsets.UTF_8)
        val manifest = try {
            JSONObject(text)
        } catch (exception: JSONException) {
            throw IOException("the profile manifest is not valid JSON: ${exception.message}", exception)
        }
        val removed = stripEphemeralLoopbackDependencies(manifest)
        if (removed.isEmpty()) return emptyList()
        writeText(file, manifest.toString(2) + "\n")
        File(directory, "pnpm-lock.yaml").delete()
        return removed
    }

    private fun stripEphemeralLoopbackDependencies(manifest: JSONObject): List<String> {
        val removed = mutableListOf<String>()
        for (field in DEPENDENCY_FIELDS) {
            val deps = manifest.optJSONObject(field) ?: continue
            val keys = buildList {
                val iterator = deps.keys()
                while (iterator.hasNext()) add(iterator.next())
            }
            for (depName in keys) {
                val spec = deps.optString(depName, "")
                if (isEphemeralLoopbackDependency(spec)) {
                    deps.remove(depName)
                    removed.add(depName)
                }
            }
        }
        return removed
    }

    /** Write `text` as UTF-8, creating parents, and fail when the bytes did not land. */
    @Throws(IOException::class)
    private fun writeText(file: File, text: String) {
        file.parentFile?.let { parent ->
            if (!parent.isDirectory && !parent.mkdirs() && !parent.isDirectory) {
                throw IOException("cannot create ${parent.absolutePath}")
            }
        }
        file.writeText(text, Charsets.UTF_8)
    }

    companion object {
        /** Profile name the full Android host is launched with. */
        const val PROFILE_NAME = "android"

        /** Lean profile name for remote-only / SSH-tunnel phones (no Agent loop, tools, SQLite, or LLMs). */
        const val CLIENT_PROFILE_NAME = "android-client"

        /** User patch layer filename, shared with every profile. */
        const val PATCH_FILENAME = "cordis.patch.yml"

        private val DEPENDENCY_FIELDS = listOf("dependencies", "optionalDependencies", "devDependencies")

        private val EPHEMERAL_LOOPBACK_DEP = Regex(
            "^https?://(localhost|127\\.0\\.0\\.1|\\[::1])(:\\d+)?(/|$)",
            RegexOption.IGNORE_CASE,
        )

        /** True when a dependency specifier points at a transient local HTTP server. */
        fun isEphemeralLoopbackDependency(spec: String): Boolean =
            EPHEMERAL_LOOPBACK_DEP.containsMatchIn(spec.trim())

        /**
         * Bundle stack in load order for the full `android` profile.
         */
        val DEFAULT_BUNDLES: List<String> = listOf(
            "@deepseek-ai/dsh-base",
            "@deepseek-ai/dsh-web-app",
            "@dsh-instant/dsh-android-app",
        )

        /**
         * Standalone lean bundle stack for `android-client` (Task 09 §2.4).
         */
        val CLIENT_BUNDLES: List<String> = listOf(
            "@dsh-instant/dsh-android-client",
        )

        fun normalizeProfileName(raw: String?): String =
            if (raw == CLIENT_PROFILE_NAME) CLIENT_PROFILE_NAME else PROFILE_NAME

        fun defaultBundlesFor(profileName: String): List<String> =
            if (normalizeProfileName(profileName) == CLIENT_PROFILE_NAME) CLIENT_BUNDLES else DEFAULT_BUNDLES

        /**
         * Empty user patch layer, byte-identical to upstream
         * `PROFILE_PATCH_TEMPLATE` (a top-level YAML array with a comment).
         */
        val PATCH_TEMPLATE: String = """
            # Your patch layer for this dsh profile, applied after every bundle layer:
            # a top-level YAML array of loader patch entries (id-targeted config
            # overrides, disables, and insert lists; `!!js` expressions allowed).
            []
        """.trimIndent() + "\n"

        /**
         * pnpm settings for the hoisted linker, byte-identical to upstream
         * `PROFILE_PNPM_WORKSPACE` (pnpm ≥10 reads these from the workspace file,
         * not `.npmrc`).
         */
        val WORKSPACE_TEMPLATE: String = """
            packages:
              - .

            nodeLinker: hoisted
            autoInstallPeers: false
        """.trimIndent() + "\n"

        /**
         * The profile manifest, formatted like `JSON.stringify(manifest, null, 2)`
         * upstream: fixed key order (`name`, `private`, `dependencies`, `dsh`) and
         * a trailing newline.
         * @param bundles ordered bundle list for `dsh.profile.bundles`.
         * @returns the JSON text to write.
         */
        fun manifestJson(bundles: List<String>, profileName: String = PROFILE_NAME): String {
            val normalized = normalizeProfileName(profileName)
            val builder = StringBuilder()
            builder.append("{\n")
            builder.append("  \"name\": \"dsh-profile-$normalized\",\n")
            builder.append("  \"private\": true,\n")
            builder.append("  \"dependencies\": {},\n")
            builder.append("  \"dsh\": {\n")
            builder.append("    \"profile\": {\n")
            builder.append("      \"bundles\": [\n")
            bundles.forEachIndexed { index, bundle ->
                builder.append("        ").append(jsonString(bundle))
                if (index < bundles.lastIndex) builder.append(',')
                builder.append('\n')
            }
            builder.append("      ]\n")
            builder.append("    }\n")
            builder.append("  }\n")
            builder.append("}\n")
            return builder.toString()
        }

        /**
         * Quote a JSON string literal.
         * @param value the raw text.
         * @returns the quoted, escaped literal.
         */
        private fun jsonString(value: String): String {
            val builder = StringBuilder(value.length + 2)
            builder.append('"')
            for (character in value) {
                when (character) {
                    '"' -> builder.append("\\\"")
                    '\\' -> builder.append("\\\\")
                    '\n' -> builder.append("\\n")
                    '\r' -> builder.append("\\r")
                    '\t' -> builder.append("\\t")
                    '\b' -> builder.append("\\b")
                    '\u000C' -> builder.append("\\f")
                    else -> if (character < ' ') {
                        builder.append("\\u%04x".format(character.code))
                    } else {
                        builder.append(character)
                    }
                }
            }
            builder.append('"')
            return builder.toString()
        }
    }
}
