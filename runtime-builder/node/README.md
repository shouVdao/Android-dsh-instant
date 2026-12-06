# Android arm64 Node.js 24 Builder (`runtime-builder/node`)

Reproducibly cross-compiles standalone **Node.js 24.23.0** (`^24.22.3 || >=26.13.1`) for
Android `arm64-v8a` (API 29+, `targetSdk >= 35` W^X compliant) as a single self-contained
ELF binary `libdsh_node.so`.

## Key Design Choices

- **Zero Termux paths**: Derived from Termux `termux-packages/packages/nodejs-lts` (v24.23.0)
  Android/NDK patches with all `@TERMUX_PREFIX@` / `/data/data/com.termux` patches removed.
  Temp directory defaults honor `TMPDIR` set by the Android host process.
- **Self-contained single binary**: OpenSSL 3.5 (with bundled Mozilla Root CAs), SQLite (with
  FTS5), Zstd, zlib, c-ares, libuv, nghttp2, simdutf, small-icu, and `libc++_static` are
  statically linked into `libdsh_node.so`. Only Android NDK system libraries (`libc.so`,
  `libm.so`, `libdl.so`, `liblog.so`) appear in `DT_NEEDED`.
  - Patches `15`–`17` enable bundled zlib (`getauxval(AT_HWCAP)` instead of NDK `cpufeatures`)
    and bundled OpenSSL `linux-aarch64` assembly + 64-bit LP64 headers (`SIXTY_FOUR_BIT_LONG`)
    on `__ANDROID__ && __aarch64__` (upstream Node's `deps/openssl/config/*_asm.h` excluded
    `__ANDROID__`, causing silent fallback to 32-bit `linux-elf` headers).
- **N-API ready**: Linked with `-Wl,--export-dynamic` so `napi_*` symbols are exported for
  native addon compatibility tests, and `-Wl,-z,max-page-size=16384` for Android 15/16
  16 KiB page alignment.
- **Pinned inputs**: Node tarball SHA-256, Android NDK r28c SHA-256, configure flags, and
  ordered patches are locked in [`lock.json`](./lock.json).

## Build on Linux x86_64

Prerequisites: `curl`, `tar`, `unzip`, `patch`, `python3`, `ninja-build`, `clang`, `lld`,
`binutils`, `file`.

```bash
chmod +x runtime-builder/node/build.sh
./runtime-builder/node/build.sh
```

Environment overrides:
- `NODE_CACHE_DIR` — download cache (default: `runtime-builder/node/.cache`)
- `NODE_WORK_DIR` — build workspace (recommended: tmpfs/SSD with >= 16 GiB free)
- `ANDROID_NDK_ROOT` — pre-extracted Android NDK r28c path
- `NODE_OUT_DIR` — output directory (default: `runtime-builder/node/out/arm64-v8a`)
- `JOBS` — parallel ninja jobs (default: `nproc`)
