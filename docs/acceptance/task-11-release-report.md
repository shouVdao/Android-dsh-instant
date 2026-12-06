# Task 11 — Release & Optional Linux Userland Acceptance Report

- **Date**: 2026-12-06
- **Device**: Physical arm64 phone (`40e91b6f`, model `24069RA21C`, Android 16 / API 36, kernel `6.1.138-android14-11`)
- **Upstream DSH**: `@deepseek-ai/dsh@0.2.3-alpha.3` (zero-fork; pinned in `runtime-builder/dsh/lock.json`)
- **Release Signing Key (Verification)**: `CN=DSH Instant Release, O=DSH Instant, C=US` (RSA-4096, SHA-256 `3f50c263618d1634e1604edf1c512fa5dec8601b077e27330235d71f4f1e2c49`, generated outside repo in scratch directory)

---

## 1. Automated Build, Test, Lint, and Security Gate Results (§5.1)

| Gate | Command | Result |
| --- | --- | --- |
| Workspace build | `pnpm run build` | **PASS** (14 workspace projects) |
| TypeScript strict check | `pnpm run typecheck` | **PASS** (0 errors) |
| Workspace unit tests | `pnpm run test` | **PASS** (including 12 tests in `@dsh-instant/dsh-android-linux-userland`) |
| Tooling tests | `pnpm run test:tooling` | **PASS** (10/10 tests: `check-workflows.test.mjs` + `verify-release-apk.test.mjs`) |
| Schema sync | `pnpm run check:schemas` | **PASS** (`schemas in sync (3 files)`) |
| Workflow SHA-pin baseline | `pnpm run check:workflows` | **PASS** (`2 file(s), 7 job(s), 26 pinned uses entry(ies)`) |
| Android Release unit tests | `.\gradlew.bat :app:testArm64ReleaseUnitTest` | **PASS** (including 10 new tests in `UpdateVerifierTest`) |
| Android Release lint | `.\gradlew.bat :app:lintArm64Release` | **PASS** (0 errors) |
| Android Release APK build | `.\gradlew.bat :app:assembleArm64Release` | **PASS** |
| Release APK security/purity gate | `node tooling/verify-release-apk.mjs android/app/build/outputs/apk/arm64/release/app-arm64-release.apk` | **PASS** |

### Release APK Measurements (`app-arm64-release.apk`)

- **File Size**: **105.78 MiB** (`110,920,825` bytes) — contains Node 24 + static `bash`/`rg`/`busybox`/`landlock-run`/`system_addon`/`tawcroot` + pruned `dsh-runtime-arm64-v8a.zip` (77.7 MiB); **zero Linux rootfs bundled** (D2).
- **APK SHA-256** (`v0.1.0-alpha.0`, `versionCode=1`): `943a2150fa385aa9b66d461362cd8e3633b0e91aaa9072231052d9c621567c44`
- **Upgrade Test APK** (`v0.2.0`, `versionCode=2`, same release key): `105.78 MiB` (`110,920,814` bytes), SHA-256 `43e8608f5235e71484507b86fd2aad9021fc373b9ed33cb0c508aa25e65b6fd1` — also passed `verify-release-apk.mjs`.
- **Manifest & Packaging**:
  - `minSdk=29`, `targetSdk=35`
  - `debuggable=false`
  - `android:extractNativeLibs=true` (`useLegacyPackaging = true`)
  - **ABIs**: `arm64-v8a` ONLY (7 native libs: `libdsh_bash.so`, `libdsh_busybox.so`, `libdsh_landlock_run.so`, `libdsh_node.so`, `libdsh_rg.so`, `libdsh_system_addon.so`, `libdsh_tawcroot.so`; `libdsh_test_addon.so` excluded from release).
  - **Secret Hygiene**: Pruned nested `node_modules/**/test/` fixtures (saving 3.8 MiB and eliminating `ssh2/test/fixtures/id_rsa` / `id_ecdsa` from the runtime zip). Zero `.env`, `*.jks`, `*.keystore`, `key.properties`, or private keys inside APK or nested runtime zip.
- **`apksigner verify --verbose --print-certs`**:
  - `Verifies` (`v3 scheme: true`)
  - `Signer #1 certificate DN: CN=DSH Instant Release, O=DSH Instant, C=US`
  - `Signer #1 certificate SHA-256 digest: 3f50c263618d1634e1604edf1c512fa5dec8601b077e27330235d71f4f1e2c49`

### Independent Linux Userland Release Assets (`runtime-builder/out/`)

- **`libdsh_tawcroot.so`** (`arm64-v8a`): `117,000` bytes (114.3 KiB), 64-bit static freestanding `ET_EXEC`, 16 KiB `PT_LOAD` aligned, zero `PT_INTERP` / `DT_NEEDED`, compiled from pinned `wmww/tawc@a49a4075228f4801dadc1eee584aed33fe8ea4ce` with NDK `28.2.13676358`.
- **`linux-userland-rootfs-arm64.tar.zst`**: **21.34 MiB** (`22,371,575` bytes), Alpine 3.21.3 `aarch64` (`bash 5.2.37`, `python3 3.12.16`, `py3-pip`, `git 2.47.3`, `curl`, `ca-certificates`, `coreutils`, `grep`, `sed`, `gawk`, `findutils`, `tar`, `gzip`, `zstd`, `diffutils`, `patch`, `less`).

---

## 2. Live Android 16 Arm64 Hardware Verification — Linux Userland (§5.2)

Executed directly on physical device `40e91b6f` using the built `libdsh_node.so` (Node 24.23.0), `libdsh_tawcroot.so`, `linux-userland-rootfs-arm64.tar.zst`, and `@dsh-instant/dsh-android-linux-userland` (`RootfsManager` + `buildTawcrootPlan` + `ensureDevView`):

| Check | Result | Recorded Device Output |
| --- | --- | --- |
| 1-byte tampered rootfs rejection | **PASS** | `TAMPER_REJECTED: OK (SHA256_MISMATCH)` — `.part` immediately deleted, zero extraction |
| Stream download + SHA-256 + zstd/tar atomic install | **PASS** | `INSTALL_OK: phase=ready active=true diskBytes=73155115 elapsedMs=7685` (7.69 s) |
| Guest `uname -a` | **PASS** | `Linux localhost 6.1.138-android14-11-g0c3d559bcd85-ab14529422 #1 SMP PREEMPT Wed Dec 3 02:05:30 UTC 2025 aarch64 GNU/Linux` |
| Guest `python3 --version` | **PASS** | `Python 3.12.16` |
| Guest `git --version` | **PASS** | `git version 2.47.3` |
| Guest `bash --version` | **PASS** | `GNU bash, version 5.2.37(1)-release (aarch64-alpine-linux-musl)` |
| Shared workspace path execution (`python3 hello.py` & `pwd`) | **PASS** | `12345` at `/data/local/tmp/tawc-e2e/workspaces/default` |
| `dsh-home/.env` isolation from guest | **PASS** | `exit=1`, `cat: /data/local/tmp/tawc-e2e/dsh-home/.env: No such file or directory` |
| Guest env secret scrub | **PASS** | Zero `DEEPSEEK_API_KEY` / `DSH_ANDROID_SESSION` / `LD_LIBRARY_PATH` in guest `env` |
| Rootfs cleanup & disk reclamation | **PASS** | `CLEAN_OK: freedBytes=73193061 installed=false currentExists=false` (~69.8 MiB reclaimed) |

---

## 3. Real-Device Release APK Cold Start, Self-Update & Tamper Rejection (§5.3)

Executed live on physical arm64 phone (`40e91b6f`, model `24069RA21C`, Android 16 / API 36) using the signed Release APK (`debuggable=false`, `targetSdk=35`):

| Check | Result | Recorded Evidence |
| --- | --- | --- |
| Clean Release v1 install (`0.1.0-alpha.0`, `code 1`) | **PASS** | `flags=[ HAS_CODE ALLOW_CLEAR_USER_DATA ]` (no `DEBUGGABLE`), `firstInstallTime=2026-12-06 15:43:57` |
| First-boot runtime extract + Node 24 ready | **PASS** | **13.16 s** (`127.0.0.1:41471`, Activity launch `532 ms`) |
| Steady cold start (force-stop → relaunch) | **PASS** | **4.83 s** (`127.0.0.1:34513`, Activity launch `317 ms`) |
| Loopback unauthenticated request gate | **PASS** | `GET http://127.0.0.1:41471/` → **`HTTP 401`** |
| Memory footprint (`dumpsys meminfo` & `ps`) | **PASS** | UI/WebView PSS `155.8 MB` (RSS `321.3 MB`), `:host` PSS `15.6 MB` (RSS `108.6 MB`), `node` (`--max-old-space-size=320`) RSS **`184.1 MB`** |
| Tampered APK (1 byte flipped) rejection (§5.3.2) | **PASS** | Rejected in-app with dialog: `安全校验失败：安装包 SHA-256 不匹配，已立即拒绝并删除损坏文件。`; installer never launched |
| Foreign-signed APK rejection (§5.3.2) | **PASS** | Rejected in-app with dialog: `安全校验失败：安装包签名指纹与当前应用不一致，已拒绝安装并删除文件。`; installer never launched |
| Same-key v0.2.0 (`code 2`) self-update & permission guide (§5.3.1) | **PASS** | Passed SHA-256 + signing-certificate check → guided to Android `安裝不明應用程式` → `onResume()` auto-launched `ACTION_INSTALL_PACKAGE` via read-only `UpdateFileProvider` → overlay upgrade succeeded (`versionCode=2`, `versionName=0.2.0`, `lastUpdateTime=2026-12-06 15:50:59`) |
| Post-upgrade data preservation & runtime continuity | **PASS** | Pre-upgrade direct host `upgrade-canary.example.com:3080` preserved intact (and did not spawn local Node until switching to `本机引擎`); `检查更新（v0.2.0）` rendered; switching to `本机引擎` booted `127.0.0.1:40039` with unauthenticated `GET /` returning **`HTTP 401`** |

---

## 4. Zero-Fork Verification (§5.4)

- `docs/upstream-prs.md` updated with Task 11 notes.
- Zero forked upstream `@deepseek-ai/*` source files exist anywhere in this repository.
