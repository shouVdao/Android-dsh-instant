package dev.dshinstant.app.runtime

/**
 * Maps the platform's native library directory name to the ABI suffix the
 * packaged runtime archive uses.
 *
 * Android names that directory after the instruction set (`lib/arm64`,
 * `lib/x86_64`, …) while the runtime builder names its archive after the full
 * ABI (`dsh-runtime-arm64-v8a.zip`). Feeding the directory name straight into
 * the asset path is what a first device run failed on: it asked for
 * `runtime/dsh-runtime-arm64.zip`, which no APK contains.
 */
internal object RuntimeAbi {
    /** @return the archive ABI, or null when [name] is neither known nor an ABI already. */
    fun fromLibraryDirectory(name: String?): String? = when (val directory = name?.trim()?.lowercase()) {
        null, "" -> null
        "arm64" -> "arm64-v8a"
        "arm" -> "armeabi-v7a"
        "x86" -> "x86"
        "x86_64" -> "x86_64"
        "riscv64" -> "riscv64"
        // Some emulator images already hand out the full ABI as the directory name.
        else -> directory.takeIf { it.contains('-') }
    }
}
