# Upstream contribution plan

Task 01 forbids forking `deepseek-harness` (decision D3). Everything the app needs
travels through contracts that are also useful upstream, so each piece below is
prepared to land as a focused pull request instead of a divergent fork.

| Contract | Upstream value | Where it lives here | Status |
| --- | --- | --- | --- |
| Versioned JSON-lines capability envelope (`request` / `response` / `error` / `event` / `cancel`, UUID or monotonic ids, timeout + cancellation semantics, 1 MiB frame budget) | Lets any thin client (mobile, IDE, automation) drive the same capability surface as the bundled web UI | `packages/android-protocol/schema/capability-ipc.schema.json` + `src/ipc.ts` | Contract frozen in task 01; PR once the Android bridge passes integration tests |
| One-time IPC credential handshake (`starting` → `auth-credential` → `ready` / `fatal` / `shutdown`) | Removes token-in-URL and token-in-argv foot-guns for embedded runtimes | `packages/android-protocol/schema/host-auth.schema.json` + `src/host-auth.ts` | Contract frozen; upstream review needed on the credential transport (`stdout` only) |
| Host registry schema (`local` / `direct` / `ssh-tunnel` / `custom`, loopback `127.0.1.0/24` tunnel range, no inline credentials) | Shared persistence format for desktop and mobile shells | `packages/android-protocol/schema/hosts.schema.json` + `src/hosts.ts` | Proposal stage; upstream currently keeps hosts in its own settings file |

## Ground rules for each PR

1. Contract-only: schemas plus pure validation helpers, no Android or Flutter code.
2. Tests mirror both directions: valid document accepted, invalid document rejected
   with a structured code (the TypeScript suite in `packages/android-protocol/test`
   is the reference; the Kotlin suite checks the mirrored copies).
3. No new runtime dependency beyond `ajv` + `ajv-formats`, both already used by the
   upstream web build.
4. Breaking changes to a frozen schema require a `PROTOCOL_VERSION` bump and a new
   `oneOf` branch that keeps the previous version parseable for one release.

## Follow-ups owned outside task 01

- Task 02: the credential handshake implementation (runtime side) plus the
  `ssh-tunnel` loopback alias allocator.
- Task 03: Android Node 24 runtime spike (S1/S2/S3) — full `process.platform === 'android'`
  and native-addon audit below.

---

## Android platform (`process.platform === 'android'`) PR backlog (Task 03 Audit)

Scanned upstream `deepseek-harness` (`0.2.3-alpha.3`, read-only, zero fork) across all
production source roots (`apps/`, `packages/`, `vendor/`, `native/`): **539** platform
references in total (**323** outside `apps/desktop` and `packages/experimental`).
Confirmed `packages/boot/app-boot/src/bundle-platform.ts` already includes `'android'` in
`NODE_PLATFORMS`, and only `@deepseek-ai/dsh-cua-bundle` declares `dsh.bundle.platforms`
(`["darwin", "win32"]`, desktop-only).

The concrete upstream items required for first-class `process.platform === 'android'` support:

| Priority | Package | Location | Phenomenon on `android-arm64` | Minimal Upstream Fix |
| --- | --- | --- | --- | --- |
| **P0 (Blocker)** | `@deepseek-ai/dsh-app-boot` | `packages/boot/app-boot/src/profile-resolution/resolver.ts:762-780` | `internalModules()` calls `require('node-addon-require-builtin').requireBuiltin(...)` unconditionally, even when Node was launched with `--expose-internals`. Real-device Android 16 (`u:r:untrusted_app`) run of unmodified `dsh --profile headless "<prompt>"` fails immediately with `MODULE_NOT_FOUND: .../node-addon-require-builtin/build/napi/napi-v9-android-arm64/require_builtin.node` (`dsh --profile headless --dump-config` exits 0 because it returns before Cordis profile boot). | Mirror `vendor/loader/src/internal.ts:110`: if `process.execArgv.includes('--expose-internals')`, load `internal/*` directly via `createRequire(import.meta.url)(id)` and only fall back to `node-addon-require-builtin` when the flag is absent. |
| **P0 (Blocker)** | `@deepseek-ai/node-addon-system` | `native/system/packages/entry/src/flock.ts:15-31`, `native/system/packages/entry/src/index.ts:72` | `loadBinding()` rejects any platform other than `'linux'` and `'darwin'` with `ERR_FLOCK_UNSUPPORTED_PLATFORM`. Both `dsh-session-persistence-jsonl/src/lease.ts` and `dsh-session-persistence-sqlite/src/lease.ts` call `tryLockExclusive(fd)` on non-`win32` hosts, breaking all session writes on Android. | Allow `platform === 'android'` in `flock.ts` (and `index.ts`), publish `@deepseek-ai/node-addon-system-android-arm64` (upstream `flock.c` already compiles verbatim with Android NDK r28c with zero C edits and passes live `flock(2)` acquire/EAGAIN/reacquire on Android 16), and support resolving the `.so`/`.node` from a read-only native library path under Android W^X (`nativeLibraryDir`). |
| **P0 (Blocker — Real-Device Discovery)** | `@deepseek-ai/dsh-session-persistence-jsonl`, `@deepseek-ai/dsh-session-persistence-sqlite`, `@deepseek-ai/dsh-attachment-local` | `packages/session/session-persistence-jsonl/src/index.ts:1420`, `generation.ts:833`; `packages/session/session-persistence-sqlite/src/cold.ts:83`, `persistence.ts:175`; `packages/attachment/attachment-local/src/store.ts:282,358` | Android AOSP SELinux policy (`untrusted_app` / `app_data_file`) forbids POSIX hard links (`link(2)`). Real-device headless session persistence fails with `dsh: EACCES: permission denied, link '.../session.v4.jsonl.zstd.<rand>.tmp' -> '.../session.v4.jsonl.zstd'`. | When `link(src, dst)` fails with `EACCES`/`EPERM` (or on `process.platform === 'android'`), fall back to `copyFile(src, dst, fs.constants.COPYFILE_EXCL)` (which preserves atomic `EEXIST` no-clobber semantics via `O_CREAT \| O_EXCL` without creating hard links) followed by `fsync` + `rm(src)`. Verified end-to-end on Android 16: full headless turn succeeds and produces valid multi-frame `.jsonl.zstd`. |
| **P1 (Subprocess / PTY)** | `@deepseek-ai/dsh-subprocess-local` | `packages/subprocess/subprocess-local/src/process-inspector.ts:556` | `createProcessInspector()` only handles `'linux'`, `'darwin'`, and `'win32'`, throwing `subprocess-local: terminal inspection is unsupported on platform android`. | Accept `'android'` in the Linux branch (`platform === 'linux' || platform === 'android'`), as Android exposes Linux `/proc/<pid>` for app-owned processes. |
| **P1 (Remote SSH)** | `@deepseek-ai/dsh-ssh` | `packages/ssh/ssh/src/index.ts:90`, `packages/ssh/ssh/src/helper.ts:57` | Hardcoded `process.platform !== 'linux' && process.platform !== 'darwin'` guard throws `SSH runtime requires a POSIX client` / `POSIX host`, blocking upstream SSH remote environments on Android. | Include `'android'` in the POSIX platform allow-list (`linux`, `darwin`, `android`). |
| **P1 (W^X Ripgrep)** | `@deepseek-ai/dsh-util-ripgrep` | `packages/util/ripgrep/src/index.ts:14-27` | `resolveRgPath()` delegates to `@vscode/ripgrep`, which ships no `android-arm64` package and would violate Android 10+ W^X if placed in writable `node_modules`. | Allow an explicit `rgPath` option or sibling executable lookup (matching the existing `pkg` sidecar pattern) so embedded Android hosts can point to `nativeLibraryDir/libdsh_rg.so`. |
| **P2 (Sandbox)** | `@deepseek-ai/dsh-sandbox-local` | `packages/sandbox/sandbox-local/src/index.ts:554` | `PLATFORM_CHAINS[process.platform]` has no `'android'` entry, so `sandbox-local` falls through to an empty chain (fail-closed). | Handled cleanly via the `ctx.sandbox` Cordis seam in Task 07 (`dsh-android-sandbox`), optionally adding an `'android'` entry upstream once Landlock kernel behavior is finalized. |
| **P2 (Optional Skill)** | `@deepseek-ai/dsh-tool-workspace-dependencies` | `packages/skill/tool-workspace-dependencies/src/index.ts:68` | `PLATFORMS = ['win32', 'darwin', 'linux']` rejects `'android'` in `parsePrimaryRuntime()`. | Add `'android'` to `PLATFORMS` if bundled Python/Node workspace dependencies are ever exposed on Android. |

### 任务 04 打包验证补充（2026-12-05）

在 Windows 上安装一份 `@deepseek-ai/dsh@0.2.3-alpha.3` 生产依赖树，直接运行
`node node_modules/@deepseek-ai/dsh/lib/bin.js web --no-open --host 127.0.0.1 --port 0`，实测：

- 浏览器 GUI 确实随 npm 包分发（`@deepseek-ai/dsh-web-frontend/dist/index.html` 与
  `assets/index-*.js`），约 4 s 后打印就绪行 `dsh web: http://127.0.0.1:<port>/?token=…`；
  不带 token 的 `GET /` 返回 401，带 token 走 303 → `./` 交换 cookie，静态资源 200。
- 该命令同样死在 `dsh-app-boot` 的 `internalModules()`：`node-addon-require-builtin` 的 npm 包
  没有任何 `android-arm64` 产物（设 `NARB_DISABLE_OPTIONAL_PACKAGE=1` 可稳定复现
  `No usable native binding found`）。所以上表 P0 第一条不只影响 headless，也影响 `dsh web`。
  任务 04 用 `--import` 预加载（`runtime-builder/android/preload.mjs`）在应用内以 JS 实现
  `requireBuiltin` 绕过此依赖，属过渡方案，上游修复后应删除。
- 有 `--import` 预加载时 stdout 可被完整接管（就绪行不再打印、进程仍正常服务），这正是
  `runtime-builder/android/host-bootstrap.mjs` 捕获实际端口交给 Kotlin 的手段。

---

## Task 07 additions: Android sandbox provider + shell adaptation (2026-12-05)

Found while implementing `@dsh-instant/dsh-sandbox-android` and
`@dsh-instant/dsh-android-shell`. The P2 `dsh-sandbox-local` row above still holds;
these are the items that still need an upstream change **even though** the
`ctx.sandbox` seam lets us ship the provider without a fork.

| # | Package / location | Phenomenon on `android-arm64` | Minimal upstream fix | Local no-fork workaround |
| --- | --- | --- | --- | --- |
| S1 | `@deepseek-ai/dsh-sandbox-local` — `packages/sandbox/sandbox-local/src/profiles.ts` (`landlockProfileArgs`), `packages/sandbox/sandbox/src/roots.ts` (`workspaceWritableRoots`) | Workspace-write grants push the literal `/tmp`, which does not exist on Android (no writable root-level tmp); the grant is at best a no-op and at worst an `ENOENT`-prone grant. Read-only grants `/` + `/dev/null` are fine. | Grant `canonicalPath(tmpdir())` (or a new `temporaryRoots` provider config) instead of the hard-coded `/tmp`, and let the deployment point it at a private directory. | Our provider builds the argv itself (`packages/dsh-sandbox-android/src/landlock.ts`, `landlockGrantArgv`): `--ro / --rw /dev/null --rw <filesDir>/tmp --rw <workspace> [--rw <extra>…] -- <argv>`. Verified by unit tests only; device probe on the current Android 16 image returns exit 125 (kernel Landlock not enforced under `untrusted_app`), so S1 is latent. |
| S2 | `@deepseek-ai/dsh-bash-local`, `@deepseek-ai/dsh-bash-sandbox` — `packages/shell/bash-local/src/index.ts` (`executeArgv(['bash','-c',command])`) | The executor hard-codes the bare name `bash` and relies on PATH. Android W^X forbids execve of app-private copies and some SELinux builds deny execve of app-data symlinks, so the device needs an absolute `bash` in `nativeLibraryDir`. | Add a `bashPath`/`shellPath` config (default `'bash'`) used by `executeArgv`, and/or honour `DSH_BASH` exported by `shell-env`. | `DshProcess.kt` publishes `bash → libdsh_bash.so` in `runtime-env/bin` first on PATH; `dsh-android-shell` composes the PATH (`src/path.ts`, `composeAndroidPath`) and, where symlink exec is denied, writes a `BASH_ENV` (`src/bashenv.ts`) that defines absolute-path functions. No fork required either way. |
| S3 | `vendor/include/src/patch.ts` — bundle patch engine (`applyPatches` / `applyEntryPatches`) | A patch entry carrying `name` is skipped with `patch: name mismatch … skipping` when it does not equal the target row's name; `name` is also stripped from the overrides. A bundle therefore cannot swap `sandbox: @deepseek-ai/dsh-sandbox-local` for `sandbox: @dsh-instant/dsh-sandbox-android` in place. | Allow an explicit replace operation (e.g. `replace: true` on the patch, or accept a `name` change while keeping `id`), and document that `config` is replaced wholesale. | Disable the upstream row and insert the Android provider under a new id: see `packages/dsh-sandbox-android/cordis.patch.yml` (merged by the lead into `packages/bundle-android-app/cordis.patch.yml`). |
| S4 | `@deepseek-ai/dsh-util-ripgrep` (same as the P1 row above) | With `rg` on PATH (our symlink) the search binary works, but the ripgrep tool still resolves through `resolveRgPath()`/`@vscode/ripgrep`, which has no `android-arm64` build and would violate W^X if copied into `node_modules`. | As P1: explicit `rgPath` option or sidecar lookup. | `dsh-android-shell` exposes the resolved `facts.rg` (`nativeLibraryDir/libdsh_rg.so`) and its `BASH_ENV` fallback makes bare `rg` exec that path inside bash. The tool-level `rgPath` row is still a lead-owned bundle config once upstream exposes it. |

Environment isolation note (no upstream change): `packages/subprocess/subprocess/src/types.ts`
`scrubbedParentEnv()` keeps `PATH`/`HOME`/locale/proxy and drops every `DSH_*` plus
`/KEY|PASSWORD|SECRET|TOKEN/i` name, which is exactly the credential boundary the sandbox
provider needs; `dsh-android-shell` additionally `unset`s `DSH_ANDROID_SESSION` in its
`BASH_ENV` in case the host ever exports it.

---

## Task 11 additions: Optional Linux userland & zero-fork audit (2026-12-06)

- **`@dsh-instant/dsh-android-linux-userland`** uses the standard Cordis `ctx.shell` seam
  and bundle patch (`cordis.patch.yml` disables `bash-sandbox` while the optional plugin is
  enabled, and restores it automatically on disable/uninstall). No upstream fork or runtime
  source modification is required.
- **Zero-fork audit**: Verified across the entire repository (`packages/`, `runtime-builder/`,
  `android/`, `tooling/`, `examples/`): zero copied or forked upstream `@deepseek-ai/*`
  source files; the packaged runtime installs unmodified published `@deepseek-ai/dsh@0.2.3-alpha.3`
  tarballs pinned in `runtime-builder/dsh/lock.json`.
