# runtime-builder

Builds the DeepSeek Harness runtime that ships **inside the Android APK** as
`assets/runtime/dsh-runtime-<abi>.zip`, plus the two Node entry points that boot
it inside the app process tree.

Everything expensive happens here on a developer machine or in CI; the device
only unzips the archive and runs Node (task 04 §2.1: "不允许在设备上构建").

## What exists

| Path | Purpose |
| --- | --- |
| `dsh/lock.json` | Pinned `@deepseek-ai/dsh` version, pinned Node and pnpm versions, per-ABI target, size budget and prune rules |
| `pack-dsh.mjs` | Installs the pinned production dependency tree, prunes it, packages a deterministic zip plus its manifest, and verifies both |
| `android/preload.mjs` | `--import` preload: makes `node-addon-require-builtin` and `@deepseek-ai/node-addon-system/flock` work on `process.platform === 'android'` |
| `android/host-bootstrap.mjs` | Host entry point: private IPC handshake with the Android foreground service, `dsh --profile web --no-open` boot, readiness interception |
| `node/`, `tools/` | Task 03 scripts that build the Node and static userland binaries (`libdsh_node.so`, `libdsh_bash.so`, …) from the NDK |

The runtime is **not** committed: `runtime-builder/out/` is git-ignored.

## Build

```powershell
# package the arm64 runtime (the only ABI with a Node build so far)
node runtime-builder/pack-dsh.mjs --abi arm64-v8a

# re-check an existing artifact without touching the network
node runtime-builder/pack-dsh.mjs --abi arm64-v8a --verify
```

Useful flags:

| Flag | Effect |
| --- | --- |
| `--verify` | Re-read the zip, re-derive the tree digest, re-check every key file, sweep for prune residue and `node --check` the bundled pnpm |
| `--rebuild` | Ignore the "up to date with the lock" fast path and produce a fresh archive |
| `--reuse-stage` | Reuse `pack-dsh.mjs`'s staged `node_modules` instead of running `npm install` again |
| `--skip-build` | Do not run the task 03 `node/build.sh` / `tools/build.sh` prerequisites |
| `--registry <url>` | Use a mirror for `npm install` |
| `--json` | Print the summary as JSON (used by CI) |

Outputs:

```
runtime-builder/out/android-assets/runtime/dsh-runtime-arm64-v8a.zip
runtime-builder/out/android-assets/runtime/dsh-runtime-arm64-v8a.zip.manifest.json
```

`android/app/build.gradle.kts` adds `runtime-builder/out/android-assets` to the
main asset set when it exists, so a debug build without the runtime still
compiles (and the app reports "no packaged runtime for this ABI"), while a
release build fails fast instead of shipping an APK whose local engine can never
start.

## What the archive contains

```
package.json                 # pinned @deepseek-ai/dsh production tree
package-lock.json
node_modules/…               # pruned: no source maps, no foreign-platform prebuilds, no tests
pnpm.mjs, worker.js, pnpmrc  # standalone pnpm bundle (no node_modules/.bin shims)
android/preload.mjs          # --import preload
android/host-bootstrap.mjs   # host entry point
runtime-manifest.json        # versions, per-key-file digests, tree digest, counts
```

The zip is deterministic (sorted names, fixed timestamps, deflate level 9 with a
store fallback) so the same lock always produces the same `sha256`. The manifest's
`sha256` is a tree digest over `name\0size\0sha256\n` lines of every entry except
the manifest itself; `RuntimeInstaller` recomputes it after extraction and
refuses to commit a tree that does not match.

## How the app uses it

1. `RuntimeInstaller` extracts the asset to `runtime/staging`, verifies the
   manifest and the tree digest, then renames it into `runtime/current`
   (the previous generation moves to `runtime/previous` only for the duration of
   the swap).
2. `DshProcess` starts `runtime-env/bin/node` with `--expose-internals
   --max-old-space-size=320 --import android/preload.mjs android/host-bootstrap.mjs`.
3. `host-bootstrap.mjs` connects to the foreground service's abstract Unix
   socket, sends `starting`/`ready`, and writes the one-shot login URL to a
   `0600` private file (task 05 replaces this channel with the
   `auth-credential` handshake).

The runtime dir (`runtime/`) is replaced wholesale on upgrade; user data lives in
`files/dsh-home/` and is never touched by the installer.

## Constraints this pipeline guarantees

- **Zero forks**: only the published `@deepseek-ai/dsh` tarballs plus the two
  entry points in `android/`; no patched upstream sources.
- **Pinned inputs**: the dsh version, Node version and pnpm version all come from
  lock files; `--verify` fails when the archive disagrees with them.
- **Platform enforcement**: `npm install` runs with `--os=android --cpu=arm64`
  (retrying with `--force` only when a dependency declares no Android build, and
  recording that in the manifest), and foreign-platform prebuilds are pruned.
- **Measured budget**: `dsh/lock.json`'s `sizeBudgetBytes` is a real measurement
  (currently 78.9 MiB of 88 MiB) with the deltas documented in
  `sizeBudgetNote`.
