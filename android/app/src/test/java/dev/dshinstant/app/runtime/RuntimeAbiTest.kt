package dev.dshinstant.app.runtime

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class RuntimeAbiTest {

    @Test
    fun mapsTheDirectoriesAndroidUnpacks() {
        assertEquals("arm64-v8a", RuntimeAbi.fromLibraryDirectory("arm64"))
        assertEquals("armeabi-v7a", RuntimeAbi.fromLibraryDirectory("arm"))
        assertEquals("x86", RuntimeAbi.fromLibraryDirectory("x86"))
        assertEquals("x86_64", RuntimeAbi.fromLibraryDirectory("x86_64"))
        assertEquals("riscv64", RuntimeAbi.fromLibraryDirectory("riscv64"))
    }

    @Test
    fun acceptsAFullAbiDirectoryAndTrimsCase() {
        assertEquals("arm64-v8a", RuntimeAbi.fromLibraryDirectory("ARM64-V8A"))
        assertEquals("arm64-v8a", RuntimeAbi.fromLibraryDirectory(" arm64 "))
    }

    @Test
    fun refusesNamesThatAreNotAnAbi() {
        assertNull(RuntimeAbi.fromLibraryDirectory(null))
        assertNull(RuntimeAbi.fromLibraryDirectory(""))
        assertNull(RuntimeAbi.fromLibraryDirectory("   "))
        assertNull(RuntimeAbi.fromLibraryDirectory("mips"))
    }
}
