# Android-dsh-instant

[中文](README.md) | **English**

**Zero-fork Android port of DeepSeek Harness (`@deepseek-ai/dsh`)** — a **thin Kotlin shell + single WebView + native Android Node 24 Host** that preserves upstream's **`everything-is-a-plugin`** architecture intact.

Your phone runs the **exact same Cordis plugin tree, the same Web plugin table (`dsh.client`), and the same Plugin Manager** as desktop: third-party plugins customize the frontend UI (slots, panels, views) and reuse or add backend services and tools without rewriting UI into a restricted mobile DSL.

---

## Highlights

- **Full `everything-is-a-plugin` parity**: Install, hot-reload (HMR), disable, and uninstall pure-JS full-stack (Host + Client) plugins directly from the in-app **Plugins** page without restarting the app or Node process.
- **Zero-fork upstream alignment**: No patched or forked `@deepseek-ai/dsh` source files and no engine diff series. Mobile behavior is composed purely through standard `android` / `android-client` profiles layered over `@deepseek-ai/dsh-base` and `@deepseek-ai/dsh-web-app`.
- **Native Android Node 24 runtime (rootless, PRoot-free, W^X-compliant)**: NDK cross-compiled `arm64-v8a` Node `24.23.0` (with built-in `node:sqlite` and `node:zlib` Zstd) plus a static lightweight toolchain (`bash`, `rg`, `busybox`) packaged as `lib*.so` in `jniLibs` (`minSdk = 29`, `targetSdk = 35`).
- **Native Android capabilities as a Cordis seam (`ctx.android`)**: Notifications, incoming system share intents, SAF file/directory pickers, camera QR scanning, clipboard, and haptics are exposed as a standard Cordis service so any third-party plugin can inject `android`.
- **Built-in remote hosts (`dsh-android-remote-hosts`)**:
  - **Direct mode (`direct`)**: Connect to any stock desktop `dsh web` instance via QR scan, login link, or device pairing — **no local reverse proxy, zero local Node startup when opening direct hosts**, and no mobile-specific plugins needed on the remote host.
  - **SSH tunnel & pluggable transports (`ctx.remoteTransport`)**: Each tunneled host gets an isolated `127.0.1.x` loopback IP so origins, cookies, and `localStorage` never bleed across hosts; includes a lean `android-client` profile (no agent loop, tools, or LLM adapters).
  - **Shell-level host switcher**: Switch back to the local engine or another remote host at any time via the native Kotlin switcher, even while viewing a remote origin.
- **Thin additive mobile UI (`dsh-android-ui`)**: Reuses upstream's built-in 390px responsive layout instead of replacing `ui-layout` or `ui-sidebar`. Safe areas (`WindowInsets`) and keyboard resizing (`adjustResize`) live in the Kotlin shell, while the unloadable client plugin adds 5-level back-gesture routing and touch polish.
- **Optional full Linux userland (`dsh-android-linux-userland`)**: The base APK stays lean with zero bundled rootfs. Power users can enable the optional plugin to download a SHA-256-verified Alpine `arm64` rootfs (`python3`, `git`, `bash`, etc.) on demand over the `ctx.shell` seam via `tawcroot`, and reclaim disk space with one tap.
- **Separate-process foreground service & parallel cold start**: The offline WebView loading page boots in parallel with the `:host` Android 14+ `specialUse` foreground service. Under memory pressure, Android evicts and auto-reconnects the WebView renderer before touching an active agent turn in `:host`.

---

## Architecture

```mermaid
flowchart TD
  subgraph APK["Android App (Thin Kotlin Shell, targetSdk 35)"]
    Shell["Shell & UI: WindowInsets safe area, adjustResize IME, back gestures, host switcher, share/notifications/QR/updates"]
    WV["Single WebView: offline boot page -> full dsh Web Client + all dsh.client plugins"]
    FGS["Separate-process Foreground Service (:host, specialUse): hosts Node 24"]
  end
  subgraph Host["Node 24.23.0 Host (dsh --profile android / android-client)"]
    Base["Stock upstream @deepseek-ai/dsh (dsh-base + dsh-web-app, zero fork)"]
    Bundle["@dsh-instant/dsh-android-app: auth, trimmed patch, additive UI"]
    Seam["ctx.android seam: notifications, share, SAF, QR scan, clipboard, haptics"]
    RH["dsh-android-remote-hosts + ctx.remoteTransport seam"]
  end
  subgraph Exec["Execution Providers (swappable via seams)"]
    Local["Default lightweight: jniLibs static bash + ripgrep + busybox + dsh-sandbox-android"]
    Linux["Optional plugin: dsh-android-linux-userland (Alpine arm64 rootfs + tawcroot)"]
    SSH["Upstream ssh provider: remote execution"]
  end
  Shell --> WV
  WV -- "Local 127.0.0.1:ephemeral-port + HttpOnly Cookie (HTTP & WebSocket)" --> Host
  WV -. "Direct remote host: direct origin (no local Node started)" .-> RemoteDirect["Stock remote dsh web"]
  WV -. "Tunneled remote host: isolated 127.0.1.x loopback IP" .-> RH
  FGS --> Host
  Seam -- "App-private Unix Socket IPC" --> Shell
  Host --> Exec
```

See [docs/architecture-direction.md](docs/architecture-direction.md) for the full design decisions (D1–D8).

---

## Repository Layout

### Node / TypeScript Workspace (`packages/` & `examples/`)

| Path | Package | Responsibility |
| --- | --- | --- |
| `packages/android-protocol` | `@dsh-instant/android-protocol` | Shared JSON Schemas and validators (host auth handshake, capability IPC envelope, host registry) |
| `packages/bundle-android-app` | `@dsh-instant/dsh-android-app` | Full local `android` profile layer over `dsh-base` + `dsh-web-app` (disables `office-kit`, lazy SQLite search) |
| `packages/bundle-android-client` | `@dsh-instant/dsh-android-client` | Lean `android-client` profile for tunneled remote hosts (omits agent loop, tools, SQLite search, and LLM adapters) |
| `packages/dsh-android-auth` | `@dsh-instant/dsh-android-auth` | Cordis `AuthenticationProvider` and one-time private IPC credential handshake |
| `packages/dsh-android` | `@dsh-instant/dsh-android` | Cordis Service Definition for `ctx.android` (types and structured error contract) |
| `packages/dsh-android-bridge` | `@dsh-instant/dsh-android-bridge` | Cordis Provider for `ctx.android` bridging to Kotlin over private IPC |
| `packages/dsh-android-notifications` | `@dsh-instant/dsh-android-notifications` | Built-in consumer posting Android notifications when background turns settle or need approval |
| `packages/dsh-android-shell` | `@dsh-instant/dsh-android-shell` | Android shell runtime adapter for bundled `bash`/`rg`/`busybox` shims and process-group teardown |
| `packages/dsh-sandbox-android` | `@dsh-instant/dsh-sandbox-android` | Android `ctx.sandbox` Provider (Landlock probe with fail-closed and approval-escalation semantics) |
| `packages/dsh-remote-transport` | `@dsh-instant/dsh-remote-transport` | Pluggable `ctx.remoteTransport` seam and deterministic `127.0.1.x` loopback IP allocator |
| `packages/dsh-android-remote-hosts` | `@dsh-instant/dsh-android-remote-hosts` | Built-in Host + Client plugin for remote hosts with `direct` and `ssh-tunnel` transports |
| `packages/dsh-android-ui` | `@dsh-instant/dsh-android-ui` | Additive WebView UI plugin (5-level back-gesture stack, safe-area/IME CSS variables, touch & overflow polish) |
| `packages/dsh-android-linux-userland` | `@dsh-instant/dsh-android-linux-userland` | Optional on-demand Alpine `arm64` rootfs + `tawcroot` provider over `ctx.shell` |
| `examples/plugin-e2e-canary` | `@dsh-instant/plugin-e2e-canary` | Unprivileged third-party full-stack canary plugin (sidebar panel + slot widget + backend tool/route + `ctx.android`) |

### Android App & Build Tooling

| Path | Responsibility |
| --- | --- |
| `android/app/src/main/java/dev/dshinstant/app/` | Thin Kotlin shell organized into `shell/`, `runtime/`, `security/`, `bridge/`, `capability/`, `hosts/`, `ui/`, `update/` |
| `runtime-builder/` | Reproducible NDK Node 24 build, static toolchain recipes, Alpine rootfs/`tawcroot` builders, and deterministic `@deepseek-ai/dsh` runtime packer (see [runtime-builder/README.md](runtime-builder/README.md)) |
| `tooling/` | Schema mirror check (`sync-schemas.mjs`), CI 40-char SHA guard (`check-workflows.mjs`), Release APK verification gate (`verify-release-apk.mjs`), and release metadata generator |
| `docs/` | Architecture constraints ([architecture-direction.md](docs/architecture-direction.md)), release runbook ([release.md](docs/release.md)), and upstream issue list ([upstream-prs.md](docs/upstream-prs.md)) |

---

## Requirements

- **Node.js**: `^24.22.3 || >=26.13.1` (`pnpm@11.28.5`)
- **JDK**: 17+ (CI uses Temurin 25)
- **Android SDK**: Platform 35 (`compileSdk = 35`, `targetSdk = 35`, `minSdk = 29`)
- **Android NDK**: Required only when rebuilding Node 24, static binaries, or `tawcroot` from source (`28.2.13676358`)
- **Target Device**: Android 10+ (API 29+) `arm64-v8a` device (`x86_64` flavor also provided for emulators)

---

## Quick Start (Build & Verify)

### 1. Install dependencies and run workspace checks

```bash
pnpm install
pnpm run build
pnpm run verify
```

`pnpm run verify` runs:
- `pnpm run typecheck` — strict TypeScript across all packages
- `pnpm run test` — unit tests across all packages
- `pnpm run test:tooling` — workflow guard and APK gate unit tests
- `pnpm run check:schemas` — ensures Android schema mirrors are in sync
- `pnpm run check:workflows` — enforces 40-char SHA pins, minimal `permissions`, and job timeouts across `.github/workflows/`

### 2. Package the Android runtime archive

```bash
# Package the pinned arm64-v8a @deepseek-ai/dsh production tree + standalone pnpm
node runtime-builder/pack-dsh.mjs --abi arm64-v8a

# Re-verify an existing archive offline
node runtime-builder/pack-dsh.mjs --abi arm64-v8a --verify
```

> Debug builds of the Kotlin shell work without the runtime archive (for direct-remote testing), whereas Release builds fail fast if it is missing.
> To also build the optional Linux userland release assets:
> ```bash
> python runtime-builder/linux-userland/build-tawcroot.py --abi arm64-v8a
> python runtime-builder/linux-userland/build-rootfs.py --abi arm64-v8a
> ```

### 3. Build and test the Android APK

```bash
cd android

# Debug unit tests, lint, and arm64 Debug APK
./gradlew :app:testArm64DebugUnitTest :app:lintArm64Debug :app:assembleArm64Debug

# Signed Release build (configure android/key.properties or DSH_RELEASE_* env vars per docs/release.md)
./gradlew :app:testArm64ReleaseUnitTest :app:lintArm64Release :app:assembleArm64Release \
  -PdshVersionName=0.1.0 -PdshVersionCode=2
```

### 4. Run the Release APK security & purity gate

```bash
node tooling/verify-release-apk.mjs android/app/build/outputs/apk/arm64/release/app-arm64-release.apk
```

See [docs/release.md](docs/release.md) for signing key custody, CI release automation, and rollback procedures.

---

## Writing Plugins for Android-dsh-instant

Any standard pure-JS `deepseek-harness` plugin (`dsh.bundle` and/or `dsh.client`) installs and runs out of the box via the mobile **Plugins** page.

To optionally tap into Android capabilities or register new remote transports, inject the built-in Cordis seams (see [examples/plugin-e2e-canary](examples/plugin-e2e-canary)):

```ts
// Activates only on Android hosts; safely ignored on desktop
export function apply(ctx) {
  ctx.inject(['android'], (androidCtx) => {
    void androidCtx.android.haptics.impact('light');
  });
}
```

- **`ctx.android`** (`@dsh-instant/dsh-android`): `notifications`, `share`, `files`, `camera.scanQr`, `clipboard`, `haptics`, and `device`, all supporting `AbortSignal` cancellation and typed `AndroidCapabilityError`.
- **`ctx.remoteTransport`** (`@dsh-instant/dsh-remote-transport`): Register custom transport providers (e.g., relay, WebRTC, mesh VPN) via `register(kind, provider)` and allocate isolated `127.0.1.x` loopback endpoints via `LoopbackAllocator`.

---

## Security Model

- **Authenticated loopback bridge**: The local Host binds only `127.0.0.1` on an ephemeral OS-assigned port. On every boot, Kotlin mints a 256-bit random credential, delivers it once over an app-private Unix domain socket, clears stale loopback cookies, and writes an `HttpOnly; SameSite=Strict` cookie via `CookieManager`. Credentials never appear in URLs, `argv`, env vars, or logs; unauthenticated loopback requests from other local apps receive `HTTP 401`.
- **Fail-closed external URI policy (`SafeUriPolicy`)**: Incoming intents, shares, and deep links reject `file://`, reject `content://` URIs with `@` / `userInfo`, reject unresolvable providers and the app's own providers, and enforce streaming byte limits.
- **Storage & guest isolation**: Read-only runtime trees (`runtime/current/`) are atomically swapped on upgrade without touching user state (`dsh-home/`). Default agent workspaces are separated from `dsh-home/`, and the optional Linux guest scrubs host secrets and denies access to `dsh-home/.env`.
- **Verified self-update**: In-app update checks query only the pinned HTTPS `latest.json`, verifying **SHA-256**, strictly monotonic `versionCode`, and **signing-certificate parity** before handing off to Android's system installer through a read-only `FileProvider`.
- **Supply-chain hygiene**: Every GitHub Actions `uses:` reference is pinned to a 40-character commit SHA and enforced by `pnpm run check:workflows`.

---

## Measured Device Baseline

Measured on a physical `arm64-v8a` device (Android 16 / API 36, signed Release APK `debuggable=false`, `targetSdk=35`, upstream `@deepseek-ai/dsh@0.2.3-alpha.3` + Node `24.23.0`):

| Metric | Measured Result |
| --- | --- |
| Release APK size (`arm64-v8a`, zero Linux rootfs) | **105.78 MiB** |
| Optional Linux rootfs asset (Alpine 3.21.3 `arm64`) | **21.34 MiB** (on-demand download; ~69.8 MiB extracted, one-tap cleanup) |
| First-boot extraction + Node 24 ready | **13.16 s** |
| Steady cold start (force-stop → Host ready) | **4.83 s** (Activity launch `317 ms`) |
| Memory footprint (`dumpsys meminfo` / `ps`) | UI/WebView PSS `155.8 MB`; `:host` PSS `15.6 MB`; Node RSS `184.1 MB` (`--max-old-space-size=320`) |
| Direct remote host cold start | Skips local Node startup (`0` local Node processes) |

---

## Known Boundaries & Upstream Collaboration

- **Native `.node` third-party plugins**: Due to Android 10+ W^X and `dlopen` restrictions in writable app storage, on-device Plugin Manager targets pure-JS plugins. Workloads needing native toolchains can enable the optional `dsh-android-linux-userland` plugin or connect to a remote host.
- **Upstream PR backlog**: In keeping with the zero-fork invariant, `process.platform === 'android'` gaps discovered during development (such as `dsh-app-boot`, `node-addon-system` `flock`, AOSP SELinux `link(2)` fallback, and `dsh-util-ripgrep`) are currently bridged without forks via `runtime-builder/android/preload.mjs` and Android bundles, and tracked for upstream contribution in [docs/upstream-prs.md](docs/upstream-prs.md).

---

## License & Brand Asset Notice

- Original source code in this repository is licensed under the [MIT License](LICENSE). Upstream DeepSeek Harness source code is also licensed under the MIT License.
- **Excluded Brand Assets (Not MIT)**: The Android application launcher icons (`android/app/src/main/res/mipmap-*/ic_launcher*` and `android/app/src/main/res/drawable/ic_launcher_*.xml`) are referenced from the official [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) icon (Copyright © 2026 DeepSeek AI) under upstream's permission for compatible ports/forks. These copyrighted brand assets are **explicitly excluded from this repository's MIT License**; see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for full attribution and downstream requirements.
