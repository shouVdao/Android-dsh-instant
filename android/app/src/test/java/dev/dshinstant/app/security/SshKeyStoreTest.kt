package dev.dshinstant.app.security

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.security.SecureRandom
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.spec.GCMParameterSpec

class SshKeyStoreTest {
    @get:Rule
    val temp = TemporaryFolder()

    private class JvmAesGcmCipher : SshKeyStore.KeyCipher {
        private val secretKey = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
        private val random = SecureRandom()

        override fun encrypt(plaintext: ByteArray): SshKeyStore.EncryptedBlob {
            val iv = ByteArray(12).also { random.nextBytes(it) }
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.ENCRYPT_MODE, secretKey, GCMParameterSpec(128, iv))
            return SshKeyStore.EncryptedBlob(iv, cipher.doFinal(plaintext))
        }

        override fun decrypt(blob: SshKeyStore.EncryptedBlob): ByteArray {
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, secretKey, GCMParameterSpec(128, blob.iv))
            return cipher.doFinal(blob.ciphertext)
        }
    }

    private val samplePem = """
        -----BEGIN OPENSSH PRIVATE KEY-----
        b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW
        QyNTUxOQAAACBTESTKEYMATERIALTHATMUSTNEVERAPPEARINPLAINTEXTONDISK123456
        -----END OPENSSH PRIVATE KEY-----
    """.trimIndent()

    @Test
    fun encryptsPrivateKeyAtRestAndNeverWritesPlaintextToDisk() {
        val dir = temp.newFolder("ssh-keys")
        val store = SshKeyStore(dir, JvmAesGcmCipher(), clock = { 1_766_000_000_000L })

        val meta = store.importKey("Work Laptop", samplePem)
        assertEquals("work-laptop", meta.identityRef)
        assertEquals("Work Laptop", meta.label)
        assertTrue(meta.fingerprint.startsWith("SHA256:"))

        // Every file on disk must NOT contain plaintext private key material.
        val files = dir.listFiles().orEmpty()
        assertTrue(files.any { it.name == "work-laptop.enc" })
        assertTrue(files.any { it.name == "index.json" })
        for (file in files) {
            val raw = file.readText()
            assertFalse("plaintext PEM leaked in ${file.name}", raw.contains("BEGIN OPENSSH PRIVATE KEY"))
            assertFalse("key material leaked in ${file.name}", raw.contains("TESTKEYMATERIAL"))
        }

        // In-memory decrypt round-trips identically.
        assertEquals(samplePem, store.readPrivateKey("work-laptop"))
        assertEquals(listOf(meta), store.list())
    }

    @Test
    fun detectsTamperedCiphertextAndSupportsDeletion() {
        val dir = temp.newFolder("ssh-keys-tamper")
        val store = SshKeyStore(dir, JvmAesGcmCipher())
        val meta = store.importKey("Build Box", samplePem)

        // Tamper with ciphertext byte -> AES-GCM authentication tag fails.
        val encFile = File(dir, "${meta.identityRef}.enc")
        val corrupted = encFile.readText().replace("\"ciphertext\":\"", "\"ciphertext\":\"AAAA")
        encFile.writeText(corrupted)
        assertThrows(Exception::class.java) {
            store.readPrivateKey(meta.identityRef)
        }

        assertTrue(store.deleteKey(meta.identityRef))
        assertTrue(store.list().isEmpty())
        assertFalse(encFile.exists())
    }

    @Test
    fun rejectsMalformedNonPemInputs() {
        val dir = temp.newFolder("ssh-keys-bad")
        val store = SshKeyStore(dir, JvmAesGcmCipher())
        assertThrows(IllegalArgumentException::class.java) {
            store.importKey("Bad", "not a private key")
        }
    }
}
