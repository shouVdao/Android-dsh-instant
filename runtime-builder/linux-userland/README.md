# Linux Userland Builder (`runtime-builder/linux-userland/`)

Reproducible, rootless build recipes for the optional `@dsh-instant/dsh-android-linux-userland` plugin:

1. **`libdsh_tawcroot.so`** (`build-tawcroot.py`):
   - Compiles the pinned `wmww/tawc` commit from `lock.json` using Android NDK `28.2.13676358`.
   - Produces a tiny static freestanding ELF (`~100 KiB`, 16 KiB `PT_LOAD` aligned, zero `PT_INTERP` / `DT_NEEDED`) placed in `nativeLibraryDir` (`useLegacyPackaging = true`) so guest execution complies with Android 10–16 W^X (`targetSdk >= 35`).
   - Output: `runtime-builder/out/linux-userland/jniLibs/<abi>/libdsh_tawcroot.so` + `tawcroot-manifest.json`.

2. **`linux-userland-rootfs-arm64.tar.zst`** (`build-rootfs.py`):
   - Never bundled into the main APK (decision D2). Published as a separate GitHub Release asset and downloaded on demand by `@dsh-instant/dsh-android-linux-userland` with mandatory SHA-256 verification.
   - Assembles a deterministic Alpine 3.21 `aarch64` rootfs containing `bash`, `git`, `python3`, `py3-pip`, `curl`, `ca-certificates`, `coreutils`, `findutils`, `grep`, `sed`, `gawk`, `tar`, `gzip`, `zstd`, `diffutils`, `patch`, `less`.
   - Converts hard links into regular files/symlinks at build time so extraction never calls `link(2)` (forbidden by Android AOSP SELinux `untrusted_app` policy).
   - Output: `runtime-builder/out/linux-userland-rootfs/linux-userland-rootfs-arm64.tar.zst` + `.manifest.json` + `SHA256SUMS.txt`.

## Usage

```powershell
# 1. Build libdsh_tawcroot.so (uses ANDROID_HOME/ndk/28.2.13676358)
python runtime-builder/linux-userland/build-tawcroot.py --abi arm64-v8a

# 2. Build linux-userland-rootfs-arm64.tar.zst
python runtime-builder/linux-userland/build-rootfs.py --abi arm64-v8a
```
