# Task 03 Spike Report — Android `arm64-v8a` Node 24 Runtime, Static Toolchain & Native Addon Audit (S1–S3)

- **Date**: 2026-12-05
- **Target ABI / API**: `arm64-v8a`, `minSdk = 29`, `targetSdk = 35` (Android 15+ strict W^X & 16 KiB ELF page alignment)
- **Verification Device**: Redmi Turbo 3 (`peridot`, model `24069RA21C`), **Android 16 (SDK 36)**, kernel `Linux 6.1.138-android14-11-g0c3d559bcd85-ab14529422 aarch64`
- **Execution Domain**: Debug APK `dev.dshinstant.app` (`targetSdk=35`, `uid=10393`), SELinux context **`u:r:untrusted_app:s0:c137,c257,c512,c768`** (non-root, no PRoot, no Termux, executed via `SpikeRunnerActivity`)
- **Upstream Baseline**: `@deepseek-ai/dsh@0.2.3-alpha.3` (strictly read-only; zero fork, zero modifications to `deepseek-harness`)

---

## Executive Verdict

| Track / Gate | Status | Key Metric / Finding |
| --- | --- | --- |
| **S1 — Standalone Node 24.23.0 (`libdsh_node.so`)** | **PASS** | **62.77 MiB** (65,820,408 B <= 80 MiB budget); `NEEDED` only `[liblog.so, libm.so, libdl.so, libc.so]`; 16 KiB aligned; 0 Termux strings; built-in `node:sqlite` (FTS5), `node:zlib` Zstd, OpenSSL 3.5.9 + Mozilla CAs, `--expose-internals`, DNS/HTTPS `fetch()` all pass on real device. |
| **S2 — Static Shell Toolchain (`bash` / `busybox` / `rg`) + Built-in `pnpm`** | **PASS** | **4.40 MiB** total (4,615,360 B <= 10 MiB budget); 0 `NEEDED`/`RPATH`/`RUNPATH`; 16 KiB aligned; `bash` seccomp-clean (`ac_cv_func_faccessat=no`); `pnpm@11.28.5` (`pnpm.mjs` + `worker.js`) `add ms@2.1.3` with `package-import-method=copy` passes (2.0–3.5s) and offline failure fails fast cleanly (1.28s, exit 1). |
| **S3 — Native Addon Audit, `filesDir` `dlopen`, `process.platform === 'android'`** | **PASS** | On Android 16 / `targetSdk=35` `u:r:untrusted_app`, `execve()` on `filesDir` is blocked (`EACCES`), while `process.dlopen()` on a `0644` arm64 `.node` in `filesDir` **succeeds** (`ping() => "dsh-test-addon-ok"`). Upstream `flock.c` & `landlock-run` compile verbatim with NDK r28c; `flock(2)` passes live contention tests; Landlock is disabled by the Android 16 kernel (`exit 125`). Full `@deepseek-ai/dsh --profile headless` round passes with 3 minimal upstream PRs simulated via `--import` shim (zero upstream edits) and produces valid multi-frame `.jsonl.zstd` (`28b52ffd`). |

---

## 1. S1 — Standalone Android `arm64-v8a` Node.js 24.23.0

### 1.1 Reproducible Build Recipe

- Recipe location: [`runtime-builder/node/`](../../runtime-builder/node/README.md) (`build.sh`, `lock.json`, `Dockerfile`, 17 ordered patches in `patches/`).
- Pinned inputs:
  - Node.js `v24.23.0` (satisfies upstream `engines.node`: `^24.22.3 || >=26.13.1`), tarball SHA-256 `762120ef4b869f99a4225f6b5c469a6f62e103569b4888ae0f56da82e14b404e`.
  - Android NDK `r28c` (`28.2.13676358`), zip SHA-256 `dfb20d396df28ca02a8c708314b814a4d961dc9074f9a161932746f815aa552f`.
  - Configure flags: `--prefix=/usr --dest-cpu=arm64 --dest-os=android --cross-compiling --without-npm --without-corepack --with-intl=small-icu --ninja`.
  - Link flags: `-Wl,-z,max-page-size=16384 -Wl,--export-dynamic -static-libstdc++ -llog`.
- Key self-contained Android patches beyond Termux's stripped (zero-`@TERMUX_PREFIX@`) base set (`01`–`14`):
  - `15-deps-zlib-android-getauxval.patch`: replaces missing NDK `<cpu-features.h>` with Bionic's `<sys/auxv.h>` `getauxval(AT_HWCAP)` so bundled zlib builds without `--shared-zlib`.
  - `16-deps-openssl-android-arm64-asm.patch`: maps `target_arch=="arm64" and OS=="android"` to `linux-aarch64` assembly in `openssl_asm.gypi` / `openssl-cl_asm.gypi` / `openssl-fips_asm.gypi`.
  - `17-deps-openssl-config-android-headers.patch`: removes `!defined(__ANDROID__)` from `OPENSSL_LINUX` guards in all 64 `deps/openssl/config/*_{asm,no-asm}.h` wrapper headers. Without this patch, bundled OpenSSL C files silently fall through to `#else` (`archs/linux-elf/`, 32-bit `BN_ULONG`) while `linux-aarch64` assembly writes 64-bit words, causing immediate Android Scudo heap-header corruption (`SIGABRT` in `BN_free` / `OSSL_DECODER_CTX_free` / `ossl_rsa_verify`). Verified post-fix via `llvm-objdump`: `BN_free` shifts by `#3` (`sizeof(BN_ULONG) == 8`).

### 1.2 ELF, Dependency, Size & Zero-Termux Audit

```text
FILE: libdsh_node.so
SIZE: 65820408 bytes (62.77 MiB; budget <= 80 MiB)
SHA256: 346c02b1541aa9c496365013fff2d7ad6200229e02ca63760da6967ed74e69a0
file: ELF 64-bit LSB pie executable, ARM aarch64, version 1 (SYSV), dynamically linked,
      interpreter /system/bin/linker64, for Android 29, built by NDK r28c (13676358), stripped
ELF Header: Class=ELF64, Type=DYN, Machine=AArch64
Dynamic NEEDED: [liblog.so], [libm.so], [libdl.so], [libc.so]
Dynamic RPATH/RUNPATH: (none)
LOAD Align: 0x4000 (16 KiB) on all 4 LOAD segments
strings com.termux / libtermux matches: 0
.dynsym N-API export: napi_module_register (GLOBAL DEFAULT)
```

### 1.3 Cold-Start Baseline (Real Device, `untrusted_app`)

Measured by spawning `libdsh_node.so -e 'process.stdout.write(process.versions.node)'` 3 consecutive times from inside `SpikeRunnerActivity`:

- Run 1: `125 ms`, Run 2: `125 ms`, Run 3: `121 ms` (**median: 125 ms**, mean: 123.7 ms).

---

## 2. S2 — Static Shell Toolchain & Built-in `pnpm`

### 2.1 Reproducible Build Recipe & Artifact Audit

- Recipe location: [`runtime-builder/tools/`](../../runtime-builder/tools/README.md) (`build.sh`, `lock.json`, `Dockerfile`).
- All three binaries are statically linked for `aarch64-linux-musl` with `-Wl,-z,max-page-size=16384`, stripped, with zero `DT_NEEDED`, zero `RPATH`/`RUNPATH`, and zero `com.termux` strings.

| Binary (`jniLibs/arm64-v8a/`) | Upstream Source | Size (Bytes / MiB) | SHA-256 | ELF Type & Align |
| --- | --- | ---: | --- | --- |
| `libdsh_bash.so` | GNU bash `5.2.37` | 1,214,848 B (1.16 MiB) | `d7c06e81cd02ceaa6dd7dad9a0b524001d8f246c0792fd8e798d0cb3208f2d9b` | `DYN` static-pie, `0x4000` |
| `libdsh_busybox.so` | BusyBox `1.37.0` (trimmed POSIX/coreutils) | 411,920 B (0.39 MiB) | `140c602cfa183ce58c8a1bc58d62898cf95b800a25e0941b14f8150a9693b71d` | `DYN` static-pie, `0x4000` |
| `libdsh_rg.so` | ripgrep `14.1.1` (Rust `1.85.1`, `+crt-static`) | 2,988,592 B (2.85 MiB) | `cfda04a6427d6f4900a7935fb267c10548bc25d7d20f85988683dc8034269936` | `EXEC` static, `0x4000` |
| **Total Static Tools** | — | **4,615,360 B (4.40 MiB)** | — | **<= 10 MiB budget** |

#### Critical Android `untrusted_app` Seccomp Discovery (`libdsh_bash.so`)

- Under `adb shell` / `run-as`, default musl-static `bash` worked; however, inside the real Zygote-spawned App `untrusted_app` seccomp-bpf sandbox, `bash -c "which rg"` and pipelines died immediately with **`SIGSYS`** (exit `159`).
- **Root cause**: `bash/lib/sh/eaccess.c` calls `faccessat(AT_FDCWD, path, X_OK, AT_EACCESS)` during `$PATH` lookups; musl's `faccessat(..., AT_EACCESS)` spawns a helper and invokes `SYS_setregid` / `SYS_setreuid`, which are explicitly forbidden by Android's `app.policy` seccomp allowlist.
- **Fix**: Added `ac_cv_func_faccessat=no ac_cv_func_eaccess=no` to `runtime-builder/tools/build.sh` so `bash` uses standard `stat()` + `geteuid()`/`getegid()`. Verified with `objdump` (no `faccessat` symbol) and on-device (`5.2.2_wx_bash_rg_busybox` passes in 28 ms under `untrusted_app` seccomp).

### 2.2 Built-in `pnpm` Packaging (`pnpm@11.28.5`)

- Extracted `dist/pnpm.mjs` (15,896,609 B) **and** its sibling `dist/worker.js` (643,174 B) from official npm `pnpm@11.28.5`.
- **Important packaging detail**: `pnpm.mjs` spawns `worker.js` via `worker_threads` during package extraction/import; shipping `pnpm.mjs` alone fails with `Worker pnpm#1 exited with code 1`. Placing `worker.js` alongside `pnpm.mjs` resolves it completely.
- Configured with `pnpm_config_package_import_method=copy` (avoiding hard links forbidden by Android SELinux `untrusted_app`). Verified online (`pnpm add ms@2.1.3` -> exit 0, `ms('2 days') === 172800000`) and offline (fails cleanly in 1.28s with `ERR_PNPM_META_FETCH_FAIL`, exit 1, zero hang).

---

## 3. S3 — Upstream Native Addon Audit, `dlopen` Boundary & `process.platform === 'android'`

### 3.1 Native Dependency Inventory (`@deepseek-ai/dsh@0.2.3-alpha.3`)

Audited via three cross-checked sources:
1. Real `npm install --omit=dev --ignore-scripts --os=android --cpu=arm64 @deepseek-ai/dsh@0.2.3-alpha.3` (631 packages resolved; `optionalDependencies` filtered for `android/arm64`).
2. Upstream `pnpm-lock.yaml` and `native/` workspace inspection.
3. Static scan of `require()` / `process.dlopen` / `createLazyRequire` / `spawn` across `apps/`, `packages/`, `vendor/`, `native/`.

| Dependency | Trigger Path in Upstream | Required for Android Headless Core? | Android `arm64-v8a` Handling Strategy |
| --- | --- | :---: | --- |
| `node-addon-require-builtin@0.1.10` | `packages/boot/app-boot/src/profile-resolution/resolver.ts:762-780` | **Yes (P0)** | Bypassed cleanly by `--expose-internals` once upstream `app-boot/resolver.ts` mirrors `vendor/loader/src/internal.ts:110` (3-line PR; zero native addon needed). |
| `@deepseek-ai/node-addon-system` (`flock.c` + `landlock-run` `main.c`) | `dsh-session-persistence-{jsonl,sqlite}/src/lease.ts` (`flock`); `dsh-sandbox-local` (`landlock-run`) | **Yes (`flock` P0); Optional (`landlock-run`)** | **Both C sources compile verbatim with Android NDK r28c (zero C edits)**: `libdsh_system_addon.so` (8,688 B, SHA-256 `8fe9bd01db838f6be1e84264d5efd1b148721a47364fd52f3b30d78303759a60`) and `libdsh_landlock_run.so` (7,624 B, SHA-256 `d19be5c61b75c3bafd6ab475dc7f091648bf6589c7edddc89a0deb6c9ac8a0fc`), `NEEDED: [libdl.so, libc.so]`, 16 KiB aligned. Ship in `jniLibs/arm64-v8a/` + upstream PR allowing `platform === 'android'` in `flock.ts`. |
| `@vscode/ripgrep` | `packages/util/ripgrep/src/index.ts` | **Yes (Search tool)** | Replaced by W^X static `nativeLibraryDir/libdsh_rg.so` (+ upstream `rgPath` override PR). |
| `node-pty` | `dsh-subprocess-local/src/index.ts:55` (`createLazyRequire`) | No (Lazy, non-fatal) | Gracefully degrades with `SUBPROCESS_PTY_UNAVAILABLE` if PTY is requested; standard piped subprocesses work via `child_process`. |
| `sharp` (`@img/sharp-*`) | `dsh-attachment-local/src/sharp.ts` (`createLazyRequire`) | No (Lazy, image normalization only) | Lazy-loaded only on image attachment resize; `@img/sharp-wasm32` already exists in upstream lockfile as a pure-WASM fallback if needed. |
| `@deepseek-ai/libreoffice-kit` | Desktop document conversion bundle | No (Disabled on Android, D6) | Omitted from Android bundle. |
| `koffi` | Windows-only FFI | No (Windows only) | Never loaded on POSIX/Android. |
| `sherpa-onnx-node` | `packages/experimental` voice-input | No (Disabled on Android) | Omitted from Android bundle. |

### 3.2 Authoritative `filesDir` `.node` `dlopen` Verdict (Real Device)

Built a minimal N-API probe addon (`libdsh_test_addon.so`, 4,448 B, SHA-256 `63faae60e6e821085c64d7efdc6c97b188c555f54ec01449a1196fa24be82fc4`, exporting `ping() => "dsh-test-addon-ok"`) with NDK r28c and tested BOTH `nativeLibraryDir` and writable `filesDir` inside `SpikeRunnerActivity`:

- **Device**: Android 16 (SDK 36), `targetSdk = 35`, kernel `6.1.138-android14-11`, SELinux `u:r:untrusted_app:s0:c137,c257,c512,c768`.
- **Control (`nativeLibraryDir/libdsh_test_addon.so`)**: `process.dlopen()` **SUCCEEDED** -> `ping() === "dsh-test-addon-ok"`.
- **Boundary Test (`filesDir/spike/test_addon.node`, mode `0644`)**: `process.dlopen()` **SUCCEEDED** -> `ping() === "dsh-test-addon-ok"`.
- **W^X Negative Control (`filesDir/spike/wx-forbidden-exec`, mode `0711`)**: `execve()` **REJECTED** (`java.io.IOException: error=13, Permission denied`).
- **Architectural Recommendation (Task 04 / 06)**:
  1. **Never rely on `execve()` from `filesDir`** — Android `targetSdk >= 29` W^X strictly blocks it (confirmed `EACCES`). All executables (`libdsh_node.so`, `libdsh_bash.so`, `libdsh_busybox.so`, `libdsh_rg.so`, `libdsh_landlock_run.so`) MUST reside in `nativeLibraryDir`.
  2. **Pre-bundle core native `.so` addons in `nativeLibraryDir` (`jniLibs/arm64-v8a/`)**: Although `dlopen()` of a `0644` `.node` file from `filesDir` succeeded on Android 16 `untrusted_app` (so third-party `android-arm64` N-API addons installed via `pnpm` are not universally blocked by the kernel on this device), Google Play policy and future Android DCL/SELinux hardening strongly favor packaging our own core native addon (`libdsh_system_addon.so`) directly in `nativeLibraryDir` with `16 KiB` alignment.

### 3.3 Live `flock(2)` & `landlock-run --probe` Results

- **`libdsh_system_addon.so` (`flock.c`)**:
  - `firstAcquireErrno`: `0` (acquired exclusive lock on `fd1`)
  - `contentionErrno`: `11` (`EAGAIN` / `EWOULDBLOCK` on `fd2` while `fd1` holds lock)
  - `reacquireAfterCloseErrno`: `0` (acquired on `fd2` immediately after `close(fd1)`)
- **`libdsh_landlock_run.so --probe` (`main.c`)**:
  - `exitCode`: `125`, `stderr`: `landlock-run: landlock is not enforced by this kernel (ABI unsupported or disabled)`.
  - Confirms Android 16 GKI `6.1.138` does not enable Landlock LSM; Task 07 (`dsh-android-sandbox`) must operate via Android UID/SELinux/App-sandbox boundary and graceful non-Landlock degradation rather than failing closed on Landlock.

### 3.4 `process.platform === 'android'` & SELinux Audit Summary

- Scanned upstream `deepseek-harness` (`apps/`, `packages/`, `vendor/`, `native/`): **539** platform checks total (**323** outside `apps/desktop` and `packages/experimental`).
- Real-device testing uncovered **3 P0 blockers** (two static + one discovered exclusively on real Android 16 SELinux) and **4 P1/P2 items**, all documented with exact file/line references and minimal upstream PR designs in [`docs/upstream-prs.md`](../upstream-prs.md):
  1. **P0**: `packages/boot/app-boot/src/profile-resolution/resolver.ts:762-780` — unconditional `node-addon-require-builtin` call ignores `--expose-internals`.
  2. **P0**: `native/system/packages/entry/src/flock.ts:15-31` — rejects `platform === 'android'`.
  3. **P0 (Real-Device SELinux Discovery)**: `dsh-session-persistence-jsonl/src/index.ts:1420` (plus `generation.ts:833`, `dsh-session-persistence-sqlite/src/{cold,persistence}.ts`, `dsh-attachment-local/src/store.ts`) — publishes temp files via POSIX hard link `link(2)`, which Android SELinux `untrusted_app` (`app_data_file`) strictly denies with `EACCES`. Falling back to `copyFile(src, dst, COPYFILE_EXCL)` preserves atomic `EEXIST` no-clobber semantics and works cleanly under `untrusted_app`.
  4. **P1/P2**: `dsh-subprocess-local/src/process-inspector.ts:556`, `dsh-ssh`, `dsh-util-ripgrep`, `dsh-sandbox-local`, `dsh-tool-workspace-dependencies`.

---

## 4. Real-Device Verification Logs (5.2 & 5.3)

All checks executed via `SpikeRunnerActivity` (`android/app/src/debug/java/dev/dshinstant/app/spike/SpikeRunnerActivity.kt`) inside the App's own `u:r:untrusted_app:s0:c137,c257,c512,c768` context (`targetSdk = 35`).

### 4.1 Online Full Suite (`mode=all`, 2026-12-05T07:51:49Z)

```text
=== DSH Android Runtime Spike (mode=all) ===
Android=16 (SDK 36), targetSdk=35
Kernel=Linux 6.1.138-android14-11-g0c3d559bcd85-ab14529422 aarch64
SELinux=u:r:untrusted_app:s0:c137,c257,c512,c768
nativeLibraryDir=/data/app/~~77h3jwoIl7aYuaLrXv0yOg==/dev.dshinstant.app-tvAXFCDrMd_1wDRRkHQNzQ==/lib/arm64
filesDir=/data/user/0/dev.dshinstant.app/files
jniLibs=libdsh_bash.so(1214848B), libdsh_busybox.so(411920B), libdsh_landlock_run.so(7624B), libdsh_node.so(65820408B), libdsh_rg.so(2988512B), libdsh_system_addon.so(8688B), libdsh_test_addon.so(4448B)
CHECK_5_3_1_WX_NEGATIVE={"path":"/data/user/0/dev.dshinstant.app/files/spike/wx-forbidden-exec","canExecute":true,"passed":true,"error":"java.io.IOException: Cannot run program \"/data/user/0/dev.dshinstant.app/files/spike/wx-forbidden-exec\": error=13, Permission denied"}
[stdout] [PASS] 5.2.1_node_version_and_cold_start (371ms): {"version":"24.23.0","satisfies":true,"platform":"android","arch":"arm64","coldStartMs":[125,125,121]}
[stdout] [PASS] 5.2.1_node_sqlite_fts5 (10ms): {"memoryRows":[{"title":"hello","body":"android node 24 sqlite fts5 works"}],"diskRows":[{"title":"disk","content":"persisted full text search verification"}],"dbBytes":24576}
[stdout] [PASS] 5.2.1_node_zlib_zstd (2ms): {"inputBytes":10800,"compressedBytes":73,"magicHex":"28b52ffd"}
[stdout] [PASS] 5.2.1_expose_internals (2ms): {"hasCascadedLoader":true,"hasResolveSync":true,"hasGetOrCreateModuleJob":true,"hasCjsResolveFilename":true,"hasGetCjsConditions":true,"hasGetDefaultConditions":true,"hasDefaultResolve":true}
[stdout] [PASS] 5.2.1_dns_and_https_fetch (958ms): {"deepseekDns":{"address":"240e:951:2c10:6010:47::7","family":6},"localhostV6":{"address":"::1","family":6},"deepseekHttpsStatus":401,"npmmirrorHttpsStatus":200,"npmmirrorPackage":"ms@2.1.3"}
[stdout] [PASS] 5.2.2_wx_bash_rg_busybox (28ms): {"bashLines":["ok","/data/user/0/dev.dshinstant.app/files/spike/bin/rg","ripgrep 14.1.1","beta","BusyBox v1.37.0 (2026-12-05 04:04:49 CST) multi-call binary."],"rgSearchOut":"2:dsh-android-needle-42"}
[stdout] [PASS] 5.2.2_builtin_pnpm_add_copy (3457ms): {"exitCode":0,"importedPath":"/data/user/0/dev.dshinstant.app/files/spike/pnpm-online-test/node_modules/ms/index.js","msResult":172800000}
[stdout] [PASS] 5.3.2_dlopen_and_native_system_probes (12ms): {"filesDirDlopen":{"loaded":true,"ping":"dsh-test-addon-ok","path":"/data/user/0/dev.dshinstant.app/files/spike/test_addon.node"},"nativeLibDirDlopen":{"loaded":true,"ping":"dsh-test-addon-ok"},"flockAddon":{"loaded":true,"firstAcquireErrno":0,"contentionErrno":11,"reacquireAfterCloseErrno":0},"landlockProbe":{"exitCode":125,"signal":null,"stdout":"","stderr":"landlock-run: landlock is not enforced by this kernel (ABI unsupported or disabled)"}}
[stdout] [PASS] 5.2.3_upstream_dsh_headless (1866ms):
  rawUnmodifiedDump.dumpConfigExitCode = 0 (13148 bytes)
  rawUnmodifiedDump.sessionProbeExitCode = 1 (MODULE_NOT_FOUND: node-addon-require-builtin/.../napi-v9-android-arm64/require_builtin.node)
  usedAndroidShim = true (--import android-shim.mjs: --expose-internals + native libdsh_system_addon.so flock + COPYFILE_EXCL link fallback)
  dumpConfigExitCode = 0 (13148 bytes)
  mockRequests = ["POST /v1/messages", "POST /v1/messages"]
  headlessExitCode = 0
  headlessStdout = "ANDROID_HEADLESS_OK"
  sessionLogPath = .../session.v4.jsonl.zstd (11000 bytes, magicHex = "28b52ffd", isZstdFrame = true)
  decompressedRecordTypes = ["session","permission/preset","sandbox/mode","approval/policy",...,"user/message","request/header","request/context","assistant/message","step/end","turn/end","session/title"]
SPIKE_SUMMARY mode=all allNodeChecksPassed=true wxNegativePassed=true
```

### 4.2 Offline `pnpm add` Boundary Test (`mode=offline`, Wi-Fi & Mobile Data Disabled, 2026-12-05T07:54:57Z)

```text
=== DSH Android Runtime Spike (mode=offline) ===
Android=16 (SDK 36), targetSdk=35
Kernel=Linux 6.1.138-android14-11-g0c3d559bcd85-ab14529422 aarch64
SELinux=u:r:untrusted_app:s0:c137,c257,c512,c768
CHECK_5_3_1_WX_NEGATIVE={"path":"/data/user/0/dev.dshinstant.app/files/spike/wx-forbidden-exec","canExecute":true,"passed":true,"error":"java.io.IOException: Cannot run program \"/data/user/0/dev.dshinstant.app/files/spike/wx-forbidden-exec\": error=13, Permission denied"}
[stdout] [PASS] 5.3.3_offline_pnpm_add (1284ms): {"exitCode":1,"elapsedMs":1282,"timedOut":false,"stdoutTail":"[ERR_PNPM_META_FETCH_FAIL] GET https://registry.npmmirror.com/is-number: fetch failed\n\nThis error happened while installing a direct dependency of /data/data/dev.dshinstant.app/files/spike/pnpm-offline-test","stderrTail":""}
SPIKE_REPORT_SAVED=/data/user/0/dev.dshinstant.app/files/spike/report-offline.json
SPIKE_SUMMARY mode=offline allNodeChecksPassed=true wxNegativePassed=true
=== SPIKE_FINISHED mode=offline exitCode=0 elapsedMs=1805 ===
```
