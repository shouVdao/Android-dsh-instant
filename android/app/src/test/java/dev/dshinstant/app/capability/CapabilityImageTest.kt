package dev.dshinstant.app.capability

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

class CapabilityImageTest {
    @get:Rule
    val temp = TemporaryFolder()

    @Test
    fun computeResizeDimensionsPreservesAspectRatioWithoutEnlargement() {
        assertEquals(
            1000 to 500,
            CapabilityImage.computeResizeDimensions(4000, 2000, 1000, 1000, withoutEnlargement = true),
        )
        assertEquals(
            800 to 600,
            CapabilityImage.computeResizeDimensions(800, 600, 2000, 2000, withoutEnlargement = true),
        )
        assertEquals(
            500 to 1000,
            CapabilityImage.computeResizeDimensions(1000, 2000, null, 1000, withoutEnlargement = true),
        )
        assertEquals(
            1 to 1,
            CapabilityImage.computeResizeDimensions(100, 100, 1, 1, withoutEnlargement = true),
        )
    }

    @Test
    fun computeInSampleSizeStaysPowerOfTwoAboveTarget() {
        assertEquals(1, CapabilityImage.computeInSampleSize(1000, 1000, 1000, 1000))
        assertEquals(2, CapabilityImage.computeInSampleSize(4000, 3000, 1500, 1500))
        assertEquals(4, CapabilityImage.computeInSampleSize(8000, 6000, 1500, 1500))
    }

    @Test
    fun confinesPathsStrictlyInsideAppPrivateRoots() {
        val filesDir = temp.newFolder("files")
        val cacheDir = temp.newFolder("cache")
        val outside = temp.newFolder("outside")
        val roots = listOf(filesDir, cacheDir)

        val insideFile = File(filesDir, "dsh-home/tmp/a.img").canonicalFile
        val outsideFile = File(outside, "secret.img").canonicalFile
        val traversal = File(filesDir, "../outside/secret.img").canonicalFile

        assertTrue(CapabilityImage.isPathInsideRoots(insideFile, roots))
        assertFalse(CapabilityImage.isPathInsideRoots(outsideFile, roots))
        assertFalse(CapabilityImage.isPathInsideRoots(traversal, roots))
    }
}
