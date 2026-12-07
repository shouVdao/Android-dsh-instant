package dev.dshinstant.app.capability

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class SafTreePathResolverTest {

    @Test
    fun resolvesPrimaryExternalStorageSubdirectory() {
        val resolved = SafTreePathResolver.resolve(
            "content://com.android.externalstorage.documents/tree/primary%3ADownload%2Fmy%20project",
        )
        assertEquals("/storage/emulated/0/Download/my project", resolved?.path)
        assertTrue(resolved?.isExternalStorage == true)
    }

    @Test
    fun resolvesPrimaryExternalStorageRoot() {
        val resolved = SafTreePathResolver.resolve(
            "content://com.android.externalstorage.documents/tree/primary%3A",
        )
        assertEquals("/storage/emulated/0", resolved?.path)
        assertTrue(resolved?.isExternalStorage == true)
    }

    @Test
    fun resolvesHomeDocumentsTree() {
        val resolved = SafTreePathResolver.resolve(
            "content://com.android.externalstorage.documents/tree/home%3Anotes%2Fwork",
        )
        assertEquals("/storage/emulated/0/Documents/notes/work", resolved?.path)
        assertTrue(resolved?.isExternalStorage == true)
    }

    @Test
    fun resolvesRemovableSdCardVolume() {
        val resolved = SafTreePathResolver.resolve(
            "content://com.android.externalstorage.documents/tree/1A2B-3C4D%3Arepos%2Fdsh",
        )
        assertEquals("/storage/1A2B-3C4D/repos/dsh", resolved?.path)
        assertTrue(resolved?.isExternalStorage == true)
    }

    @Test
    fun resolvesDownloadsRawAndRootTrees() {
        val raw = SafTreePathResolver.resolve(
            "content://com.android.providers.downloads.documents/tree/raw%3A%2Fstorage%2Femulated%2F0%2FDownload%2Fcode",
        )
        assertEquals("/storage/emulated/0/Download/code", raw?.path)
        assertTrue(raw?.isExternalStorage == true)

        val root = SafTreePathResolver.resolve(
            "content://com.android.providers.downloads.documents/tree/downloads",
        )
        assertEquals("/storage/emulated/0/Download", root?.path)
    }

    @Test
    fun rejectsCloudProvidersAndTraversalPaths() {
        assertNull(
            SafTreePathResolver.resolve(
                "content://com.google.android.apps.docs.storage/tree/acc%3D1%3Bdoc%3D42",
            ),
        )
        assertNull(
            SafTreePathResolver.resolve(
                "content://com.android.externalstorage.documents/tree/primary%3A..%2F..%2Fetc",
            ),
        )
        assertNull(
            SafTreePathResolver.resolve("file:///storage/emulated/0/Download"),
        )
    }
}
