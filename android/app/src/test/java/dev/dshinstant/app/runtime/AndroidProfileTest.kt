package dev.dshinstant.app.runtime

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.IOException

/**
 * The profile contract of task 06 §B: the on-device profile is created once with
 * upstream's exact file shapes, an existing profile is never overwritten, and
 * safe-mode recovery moves the broken user layer aside while keeping installed
 * dependencies.
 */
class AndroidProfileTest {
    @get:Rule
    val temporary = TemporaryFolder()

    private lateinit var home: File

    private fun newProfile(): AndroidProfile {
        home = temporary.newFolder("files")
        return AndroidProfile(home)
    }

    @Test
    fun createsTheProfileUnderTheDshHomeProfilesDirectory() {
        val profile = newProfile()

        assertEquals(File(home, "profiles/android"), profile.directory)
        assertEquals(File(profile.directory, "cordis.patch.yml"), profile.patchPath)
        assertEquals(File(profile.directory, "package.json"), profile.manifestPath)
        assertEquals(File(profile.directory, "pnpm-workspace.yaml"), profile.workspacePath)
    }

    @Test
    fun createsTheThreeFilesOnFirstLaunch() {
        val profile = newProfile()

        val created = profile.ensureInitialized()

        assertEquals(listOf("package.json", "cordis.patch.yml", "pnpm-workspace.yaml"), created.paths)
        assertTrue(profile.manifestPath.isFile)
        assertTrue(profile.patchPath.isFile)
        assertTrue(profile.workspacePath.isFile)

        val manifest = JSONObject(profile.manifestPath.readText())
        assertEquals("dsh-profile-android", manifest.getString("name"))
        assertTrue(manifest.getBoolean("private"))
        assertEquals(0, manifest.getJSONObject("dependencies").length())
        val bundles = manifest.getJSONObject("dsh").getJSONObject("profile").getJSONArray("bundles")
        assertEquals(
            listOf("@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "@dsh-instant/dsh-android-app"),
            (0 until bundles.length()).map(bundles::getString),
        )
    }

    @Test
    fun writesTheUpstreamPatchAndWorkspaceTemplates() {
        val profile = newProfile()

        profile.ensureInitialized()

        val patch = profile.patchPath.readText()
        assertTrue(patch.startsWith("# Your patch layer for this dsh profile"))
        assertEquals("[]", patch.trim().lineSequence().last())
        assertEquals(
            "packages:\n  - .\n\nnodeLinker: hoisted\nautoInstallPeers: false\n",
            profile.workspacePath.readText(),
        )
    }

    @Test
    fun writesTheManifestFormattedLikeUpstream() {
        val profile = newProfile()

        profile.ensureInitialized()

        assertEquals(
            """
            {
              "name": "dsh-profile-android",
              "private": true,
              "dependencies": {},
              "dsh": {
                "profile": {
                  "bundles": [
                    "@deepseek-ai/dsh-base",
                    "@deepseek-ai/dsh-web-app",
                    "@dsh-instant/dsh-android-app"
                  ]
                }
              }
            }
            """.trimIndent() + "\n",
            profile.manifestPath.readText(),
        )
    }

    @Test
    fun neverOverwritesAnExistingProfile() {
        val profile = newProfile()
        profile.ensureInitialized()
        val editedManifest = """{"name":"dsh-profile-android","dependencies":{"is-odd":"3.0.1"}}"""
        profile.manifestPath.writeText(editedManifest)
        profile.patchPath.writeText("[]\n")

        val created = profile.ensureInitialized()

        assertEquals(emptyList<String>(), created.paths)
        assertEquals(editedManifest, profile.manifestPath.readText())
        assertEquals("[]\n", profile.patchPath.readText())
    }

    @Test
    fun recoveryBacksUpTheUserPatchAndRestoresTheDefaultBundles() {
        val profile = newProfile()
        profile.ensureInitialized()
        profile.manifestPath.writeText(
            """
            {"name":"dsh-profile-android","dependencies":{"is-odd":"3.0.1"},
             "dsh":{"profile":{"bundles":["@evil/bundle"]}}}
            """.trimIndent(),
        )
        profile.patchPath.writeText("- insert: [ broken\n")

        val recovery = profile.recover()

        val backup = recovery.backup
        assertNotNull(backup)
        assertEquals(profile.directory, backup!!.parentFile)
        assertTrue(backup.name.startsWith("cordis.patch.yml.bak-"))
        assertEquals("- insert: [ broken\n", backup.readText())
        assertEquals(profile.directory, recovery.profileDirectory)

        val manifest = JSONObject(profile.manifestPath.readText())
        assertEquals("3.0.1", manifest.getJSONObject("dependencies").getString("is-odd"))
        val bundles = manifest.getJSONObject("dsh").getJSONObject("profile").getJSONArray("bundles")
        assertEquals(AndroidProfile.DEFAULT_BUNDLES, (0 until bundles.length()).map(bundles::getString))
        assertEquals(AndroidProfile.PATCH_TEMPLATE, profile.patchPath.readText())
    }

    @Test
    fun recoveryWithoutAPatchStillRestoresTheDefaults() {
        val profile = newProfile()
        profile.ensureInitialized()
        profile.patchPath.delete()
        profile.manifestPath.writeText(
            """{"name":"dsh-profile-android","dsh":{"profile":{"bundles":["@evil/bundle"]}}}""",
        )

        val recovery = profile.recover()

        assertNull(recovery.backup)
        assertEquals(AndroidProfile.PATCH_TEMPLATE, profile.patchPath.readText())
        val bundles = JSONObject(profile.manifestPath.readText())
            .getJSONObject("dsh").getJSONObject("profile").getJSONArray("bundles")
        assertEquals(AndroidProfile.DEFAULT_BUNDLES, (0 until bundles.length()).map(bundles::getString))
    }

    @Test
    fun recoveryKeepsManifestFieldsItDoesNotOwn() {
        val profile = newProfile()
        profile.ensureInitialized()
        profile.manifestPath.writeText(
            """
            {"name":"dsh-profile-android","dependencies":{},
             "dsh":{"profile":{"bundles":["@evil/bundle"],"note":"keep me"}}}
            """.trimIndent(),
        )

        profile.recover()

        val manifest = JSONObject(profile.manifestPath.readText())
        assertEquals("dsh-profile-android", manifest.getString("name"))
        assertEquals("keep me", manifest.getJSONObject("dsh").getJSONObject("profile").getString("note"))
    }

    @Test
    fun recoveryReportsABrokenManifestInsteadOfSilentlyResettingIt() {
        val profile = newProfile()
        profile.ensureInitialized()
        profile.manifestPath.writeText("{not json")

        val failure = runCatching { profile.recover() }.exceptionOrNull()

        assertTrue(failure is IOException)
        assertTrue(profile.patchPath.exists())
        assertEquals(AndroidProfile.PATCH_TEMPLATE, profile.patchPath.readText())
    }

    @Test
    fun recoveryOnAMissingProfileDirectoryCreatesNothingUnexpected() {
        val profile = newProfile()
        assertFalse(profile.directory.exists())

        val recovery = profile.recover()

        assertNull(recovery.backup)
        assertFalse(profile.manifestPath.exists())
        assertEquals(AndroidProfile.PATCH_TEMPLATE, profile.patchPath.readText())
    }

    @Test
    fun createsLeanAndroidClientProfileWithoutBaseOrWebAppBundles() {
        home = temporary.newFolder("files-client")
        val clientProfile = AndroidProfile(home, AndroidProfile.CLIENT_PROFILE_NAME)

        clientProfile.ensureInitialized()

        assertEquals(File(home, "profiles/android-client"), clientProfile.directory)
        val manifest = JSONObject(clientProfile.manifestPath.readText())
        assertEquals("dsh-profile-android-client", manifest.getString("name"))
        val bundles = manifest.getJSONObject("dsh").getJSONObject("profile").getJSONArray("bundles")
        assertEquals(
            listOf("@dsh-instant/dsh-android-client"),
            (0 until bundles.length()).map(bundles::getString),
        )
    }

    @Test
    fun ensureInitializedStripsEphemeralLocalhostDependenciesAndStaleLockfile() {
        val profile = newProfile()
        profile.ensureInitialized()
        profile.manifestPath.writeText(
            """
            {
              "name": "dsh-profile-android",
              "private": true,
              "dependencies": {
                "is-odd": "3.0.1",
                "dsh-plugin-canary": "http://127.0.0.1:8765/dsh-plugin-canary.tgz",
                "temp-local": "http://localhost:3000/pkg.tgz"
              },
              "dsh": { "profile": { "bundles": ["@deepseek-ai/dsh-base"] } }
            }
            """.trimIndent(),
        )
        val lockfile = File(profile.directory, "pnpm-lock.yaml").apply {
            writeText("lockfileVersion: '9.0'\n")
        }

        profile.ensureInitialized()

        val deps = JSONObject(profile.manifestPath.readText()).getJSONObject("dependencies")
        assertEquals("3.0.1", deps.getString("is-odd"))
        assertFalse(deps.has("dsh-plugin-canary"))
        assertFalse(deps.has("temp-local"))
        assertFalse(lockfile.exists())
    }

    @Test
    fun recoveryAlsoStripsEphemeralLocalhostDependencies() {
        val profile = newProfile()
        profile.ensureInitialized()
        profile.manifestPath.writeText(
            """
            {
              "name": "dsh-profile-android",
              "dependencies": {
                "is-odd": "3.0.1",
                "broken-local": "http://127.0.0.1:8765/broken.tgz"
              },
              "dsh": { "profile": { "bundles": ["@evil/bundle"] } }
            }
            """.trimIndent(),
        )

        profile.recover()

        val deps = JSONObject(profile.manifestPath.readText()).getJSONObject("dependencies")
        assertEquals("3.0.1", deps.getString("is-odd"))
        assertFalse(deps.has("broken-local"))
    }
}
