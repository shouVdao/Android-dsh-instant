package dev.dshinstant.app.security

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.system.Os
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.security.KeyStore
import java.security.MessageDigest
import java.time.Instant
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Android Keystore-backed encrypted vault for SSH private keys (Task 09 §2.2 & §4).
 *
 * Design:
 * - Each imported private key PEM is encrypted with an AES-256-GCM wrapping key
 *   generated inside `AndroidKeyStore` (hardware-backed when available; key
 *   bytes never leave the Keystore).
 * - Only the random IV + ciphertext land on disk inside `filesDir/ssh-keys/`
 *   (`0700` dir, `0600` files); `hosts.json` stores only the opaque `identityRef`.
 * - Plaintext PEM is decrypted strictly in memory when the same-UID Node host
 *   requests `sshKeys.readPrivateKey` over the private `0600` capability socket,
 *   and is never logged or persisted.
 */
class SshKeyStore(
    private val directory: File,
    private val cipher: KeyCipher,
    private val clock: () -> Long = System::currentTimeMillis,
) {
    /** Public metadata safe to display in the UI and list over IPC. */
    data class KeyMeta(
        val identityRef: String,
        val label: String,
        val fingerprint: String,
        val createdAt: String,
    )

    /** Swappable AES-GCM wrapping interface so JVM unit tests run without AndroidKeyStore. */
    interface KeyCipher {
        fun encrypt(plaintext: ByteArray): EncryptedBlob
        fun decrypt(blob: EncryptedBlob): ByteArray
    }

    data class EncryptedBlob(val iv: ByteArray, val ciphertext: ByteArray)

    private val lock = Any()
    private val indexFile = File(directory, "index.json")

    fun list(): List<KeyMeta> = synchronized(lock) {
        readIndex().sortedBy { it.createdAt }
    }

    @Throws(IllegalArgumentException::class, IOException::class)
    fun importKey(label: String, privateKeyPem: String, requestedRef: String? = null): KeyMeta = synchronized(lock) {
        val cleanLabel = label.trim().take(64)
        require(cleanLabel.isNotEmpty()) { "SSH key label must not be empty" }
        val normalizedPem = privateKeyPem.trim()
        require(normalizedPem.contains("PRIVATE KEY-----") && normalizedPem.length in 64..MAX_KEY_CHARS) {
            "SSH private key must be a valid PEM or OpenSSH private key"
        }

        ensurePrivateDirectory()
        val existing = readIndex().toMutableList()
        val alias = if (!requestedRef.isNullOrBlank()) {
            val trimmed = requestedRef.trim().lowercase()
            require(IDENTITY_REF.matches(trimmed)) { "invalid identityRef" }
            trimmed
        } else {
            deriveAlias(cleanLabel, existing.map { it.identityRef }.toSet())
        }

        val pemBytes = normalizedPem.toByteArray(Charsets.UTF_8)
        val encrypted = try {
            cipher.encrypt(pemBytes)
        } finally {
            pemBytes.fill(0)
        }

        val payload = JSONObject()
            .put("version", 1)
            .put("iv", Base64.getEncoder().encodeToString(encrypted.iv))
            .put("ciphertext", Base64.getEncoder().encodeToString(encrypted.ciphertext))
            .toString()

        val keyFile = keyFileFor(alias)
        writePrivateFile(keyFile, payload)

        val meta = KeyMeta(
            identityRef = alias,
            label = cleanLabel,
            fingerprint = fingerprintOf(normalizedPem),
            createdAt = Instant.ofEpochMilli(clock()).toString(),
        )
        existing.removeAll { it.identityRef == alias }
        existing.add(meta)
        writeIndex(existing)
        meta
    }

    @Throws(IllegalArgumentException::class, IOException::class)
    fun readPrivateKey(identityRef: String): String = synchronized(lock) {
        val alias = identityRef.trim().lowercase()
        require(IDENTITY_REF.matches(alias)) { "invalid identityRef" }
        val keyFile = keyFileFor(alias)
        if (!keyFile.isFile) {
            throw IOException("SSH key '$alias' does not exist")
        }
        val doc = JSONObject(keyFile.readText(Charsets.UTF_8))
        val iv = Base64.getDecoder().decode(doc.getString("iv"))
        val ciphertext = Base64.getDecoder().decode(doc.getString("ciphertext"))
        val plaintext = cipher.decrypt(EncryptedBlob(iv, ciphertext))
        try {
            String(plaintext, Charsets.UTF_8)
        } finally {
            plaintext.fill(0)
        }
    }

    fun deleteKey(identityRef: String): Boolean = synchronized(lock) {
        val alias = identityRef.trim().lowercase()
        if (!IDENTITY_REF.matches(alias)) return false
        val keyFile = keyFileFor(alias)
        val fileDeleted = keyFile.delete()
        val existing = readIndex().toMutableList()
        val metaDeleted = existing.removeAll { it.identityRef == alias }
        if (metaDeleted) writeIndex(existing)
        fileDeleted || metaDeleted
    }

    private fun keyFileFor(alias: String): File = File(directory, "$alias.enc")

    private fun readIndex(): List<KeyMeta> {
        if (!indexFile.isFile) return emptyList()
        return try {
            val array = JSONArray(indexFile.readText(Charsets.UTF_8))
            buildList(array.length()) {
                for (i in 0 until array.length()) {
                    val obj = array.optJSONObject(i) ?: continue
                    val ref = obj.optString("identityRef")
                    if (!IDENTITY_REF.matches(ref)) continue
                    add(
                        KeyMeta(
                            identityRef = ref,
                            label = obj.optString("label", ref),
                            fingerprint = obj.optString("fingerprint", ""),
                            createdAt = obj.optString("createdAt", ""),
                        ),
                    )
                }
            }
        } catch (_: Exception) {
            emptyList()
        }
    }

    private fun writeIndex(entries: List<KeyMeta>) {
        ensurePrivateDirectory()
        val array = JSONArray()
        for (entry in entries) {
            array.put(
                JSONObject()
                    .put("identityRef", entry.identityRef)
                    .put("label", entry.label)
                    .put("fingerprint", entry.fingerprint)
                    .put("createdAt", entry.createdAt),
            )
        }
        writePrivateFile(indexFile, array.toString(2) + "\n")
    }

    private fun ensurePrivateDirectory() {
        if (!directory.isDirectory) directory.mkdirs()
        runCatching { Os.chmod(directory.absolutePath, 0x1c0) } // 0700
    }

    private fun writePrivateFile(file: File, text: String) {
        val next = File(file.parentFile, "${file.name}.next")
        next.writeText(text, Charsets.UTF_8)
        runCatching { Os.chmod(next.absolutePath, 0x180) } // 0600
        if (!next.renameTo(file)) {
            file.writeText(text, Charsets.UTF_8)
            next.delete()
        }
        runCatching { Os.chmod(file.absolutePath, 0x180) } // 0600
    }

    private fun deriveAlias(label: String, taken: Set<String>): String {
        val slug = label.lowercase()
            .replace(Regex("[^a-z0-9._-]+"), "-")
            .trim('-', '.', '_')
            .ifEmpty { "ssh-key" }
            .take(48)
        val base = if (slug.first().isLetterOrDigit()) slug else "k-$slug"
        if (base !in taken) return base
        var suffix = 2
        while (true) {
            val candidate = "${base.take(56)}-$suffix"
            if (candidate !in taken) return candidate
            suffix += 1
        }
    }

    private fun fingerprintOf(pem: String): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(pem.toByteArray(Charsets.UTF_8))
        val short = Base64.getEncoder().withoutPadding().encodeToString(digest).take(16)
        return "SHA256:$short"
    }

    /** Hardware/TEE-backed Android Keystore AES-256-GCM wrapping cipher. */
    class AndroidKeystoreCipher(private val keyAlias: String = MASTER_KEY_ALIAS) : KeyCipher {
        private fun getOrCreateKey(): SecretKey {
            val ks = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
            val existing = ks.getKey(keyAlias, null) as? SecretKey
            if (existing != null) return existing
            val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
            val spec = KeyGenParameterSpec.Builder(
                keyAlias,
                KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
            )
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .setRandomizedEncryptionRequired(true)
                .build()
            generator.init(spec)
            return generator.generateKey()
        }

        override fun encrypt(plaintext: ByteArray): EncryptedBlob {
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey())
            val ciphertext = cipher.doFinal(plaintext)
            return EncryptedBlob(iv = cipher.iv, ciphertext = ciphertext)
        }

        override fun decrypt(blob: EncryptedBlob): ByteArray {
            val cipher = Cipher.getInstance(TRANSFORMATION)
            cipher.init(Cipher.DECRYPT_MODE, getOrCreateKey(), GCMParameterSpec(GCM_TAG_BITS, blob.iv))
            return cipher.doFinal(blob.ciphertext)
        }
    }

    companion object {
        private const val ANDROID_KEYSTORE = "AndroidKeyStore"
        private const val MASTER_KEY_ALIAS = "dsh_instant_ssh_vault_v1"
        private const val TRANSFORMATION = "AES/GCM/NoPadding"
        private const val GCM_TAG_BITS = 128
        private const val MAX_KEY_CHARS = 32_768
        private val IDENTITY_REF = Regex("^[a-z0-9][a-z0-9._-]{0,63}$")

        fun createDefault(context: Context): SshKeyStore =
            SshKeyStore(File(context.filesDir, "ssh-keys"), AndroidKeystoreCipher())
    }
}
