# Task 07 implementation notes

Status: **implemented + unit-tested on the host; device behaviour unverified.**
Date: 2026-12-05. Owner: task07 agent. Repo: `C:\Users\33434\Documents\GitHub\dsh-instant`.

## 1. What ships

### `packages/dsh-sandbox-android` — the real `ctx.sandbox` provider

| File | Purpose |
| --- | --- |
| `src/contract.ts` | Mirrored upstream `@deepseek-ai/dsh-sandbox` types (`SandboxMode`, `SandboxPolicy`, `ConfinedArgv`, runner-failure rules) plus `SandboxUnavailableError` (`SANDBOX_UNAVAILABLE`), `SandboxInvalidRootError` (`SANDBOX_INVALID_ROOT`), `SandboxModeError`, `SandboxConfigError`. No `@deepseek-ai/*` import: out-of-tree plugins are mounted structurally, and the package has no dependency on the upstream tree. |
| `src/workspace.ts` | Canonicalisation (`realpath.native`, lexical fallback), segment-aware `isInside`, `validateWorkspaceRoot` / `validateAuxiliaryRoot`. Rejects `dsh-home/` and anything below it, relative paths, `/`, missing dirs, and workspaces outside `<appData>/workspaces` unless `allowOutsideWorkspacesRoot`. |
| `src/landlock.ts` | `landlock-run --probe` wrapper (bounded `spawnSync`, sanitised env, exact stdout lines), grant argv builder and `[launcher, …grants, '--', …argv]` wrapper. `125` is treated as launcher failure; `enforcement: 'full'` only on `landlock: fully enforced`. |
| `src/policy.ts` | Exhaustive tier decision: probe `full`/`partial` → Landlock with that enforcement; `unusable` → `strict` / `approval` (errors, no enforcement claim) or `app-uid` (`partial`). |
| `src/config.ts` | Defaults from `DSH_HOME` (`<appData>/dsh-home`): `workspacesRoot=<appData>/workspaces`, `tempRoot=<appData>/tmp`, `launcherPath=landlock-run`; validates fallback enum, timeouts, absolute paths. |
| `src/provider.ts` | `AndroidSandboxProvider`: TTL-cached, single-flight probe; abort checks; rejects `danger-full-access` (upstream never calls `confine()` for it — the rejection catches mis-wired callers rather than silently running unconfined); verifies workspace/additional roots/temp root on every call. |
| `src/index.ts` | Cordis plugin `name='sandbox-android'`, `inject=[]`; registers the live provider via `ctx.provide('sandbox', provider)` (falls back to `ctx.set`), probes asynchronously and logs the tier. |
| `cordis.patch.yml` | Bundle rows the lead merges: disable `sandbox` (`dsh-sandbox-local`), insert `sandbox-android`, and a recommended `sandbox-policy.workspaceRoot` override. |

Contract decisions:
- **Fail closed.** `strict` (default) throws `SANDBOX_UNAVAILABLE`; no code path runs the
  argv unconfined. `danger-full-access` is rejected by the provider.
- **Truthful enforcement.** `full` requires the exact probe line; a partial-ABI kernel
  gets `partial`; the App-UID fallback always reports `partial` and carries no denial
  signatures/runner rules (nothing will ever trip them).
- **Android temp.** Where upstream grants `/tmp`, we grant `<appData>/tmp` (validated at
  boot and per call). `/dev/null` and `--ro /` match upstream.
- **Env isolation.** The probe env drops `DSH_*` and `*KEY|PASSWORD|SECRET|TOKEN*`; the
  child env is the caller's (upstream `scrubbedParentEnv()` already strips `DSH_*` and
  secret-shaped names). No credential is ever placed in argv or granted roots.

### `packages/dsh-android-shell` — thin adaptation, no `ctx.shell` reimplementation

| File | Purpose |
| --- | --- |
| `src/path.ts` | `composeAndroidPath`: shims → runtime bin → extra → `/system/bin` → `/system/xbin` → inherited PATH, absolute-only, first-wins, trailing-slash normalisation. |
| `src/shims.ts` | Link plan/`ensureShimLinks` for `<appData>/runtime/shims` (bash, rg, busybox, landlock-run + busybox applets). Binaries win over applets; invalid applet names rejected; idempotent, replaces stale links/files. Lives outside `runtime-env/bin` because `DshProcess.linkTools()` wipes that directory on every host start. |
| `src/bashenv.ts` | Deterministic `BASH_ENV` generator: prepends PATH, exports HOME/TMPDIR/TMP, defines absolute-path functions (default `rg`) when PATH lookup fails, unsets `DSH_ANDROID_SESSION`; written mode `0600`. |
| `src/runtime.ts` | `findRuntimeBin` (override → `DSH_RUNTIME_ENV_BIN` → PATH `runtime-env/bin` → `$DSH_RUNTIME_DIR/runtime-env/bin`), tool resolution, `verifyToolchain`, `isExecDenial`, `defaultShimsDir`. |
| `src/index.ts` | Plugin `name='android-shell'`, `inject=[]`; `installShellEnvironment` (pure-ish, injectable fs/io/env) + `apply` registers service `android-shell`. |
| `cordis.patch.yml` | Insert row for the lead's bundle patch. |

Why no `ctx.shell` provider: upstream `dsh-bash-sandbox` already spawns `bash -c` by
bare name, and the binary is first on PATH; duplicating foreground/background/spill/
process-group semantics would be a second implementation to keep in sync. The only gap
upstream has is an absolute shell path (see `docs/upstream-prs.md` S2), which this
package papers over via PATH + `BASH_ENV`.

## 2. Verified (exact commands + results)

```
pnpm --filter @dsh-instant/dsh-sandbox-android run typecheck   # clean (tsc src + test, TS 7.0.2)
pnpm --filter @dsh-instant/dsh-sandbox-android run test        # 5 files, 60 tests passed (368 ms)
pnpm --filter @dsh-instant/dsh-android-shell  run typecheck    # clean
pnpm --filter @dsh-instant/dsh-android-shell  run test         # 5 files, 38 tests passed (265 ms)
```

98 unit tests total. They cover: probe success/failure/timeout/125 and accurate
enforcement; read-only vs workspace-write grants (and rejection of `danger-full-access`);
workspace validation rejecting `dsh-home` before any spawn; no secret/session strings in
probe argv/env; abort leaves zero spawns; TTL cache single-flight; PATH ordering and
relative-entry rejection; idempotent shims; `BASH_ENV` quoting/0600; runtime-fact
resolution; `apply()` service registration and config derivation.

pnpm prints a non-fatal `Unsupported engine` warning (Node v26.9.0 vs wanted
`^24.22.3 || >=26.13.1`); tests run on the installed Node.

## 3. Unverified — device work for the lead

Nothing below was executed by this agent (no Gradle/adb). Use the app UI to run a shell
tool, then inspect with `adb`.

1. **Landlock probe.** `adb shell run-as <applicationId> <filesDir>/runtime-env/bin/landlock-run --probe; echo "exit=$?"`
   Expected on the current Android 16 image: `landlock-run: landlock is not enforced by this kernel …`, `exit=125` → tier 2. Record stdout/stderr in the acceptance log.
2. **bash semantics.** `[[ -n "ok" ]] && arr=(a b c); echo "${arr[1]}"` → `b` (GNU bash, not mksh).
3. **rg + pipelines.** `rg -n "deepseek" <workspace>`; `find . -name '*.md' | xargs sed -n '1p' | sort | head -5`; `printf 'x\n' | awk '{print $1}'`; `tar -cf /tmp/t.tar <dir> && tar -tf /tmp/t.tar`.
4. **Spill.** `seq 1 20000` (>100 KB) and confirm the tool result references a spill file and the foreground result still succeeds.
5. **Cancel.** Start `sleep 60` in a background tool call, tap stop, then
   `adb shell ps -ef | Select-String sleep` (or `run-as <applicationId> ps -ef`) → no `sleep`/`bash` child within ~3 s.
6. **Sandbox denial.** With `fallback: strict`, a write outside the workspace should produce
   `SANDBOX_UNAVAILABLE` and no side effect. With Landlock available, expect
   `[sandbox: file access denied under workspace-write mode]` + approval dialog.
   Confirm `dsh-home` is never selectable as a workspace root.
7. **Credentials.** `env` (and `bash -c 'env'`) must not contain `dsh-android-session`,
   `DEEPSEEK_*`, `*_TOKEN`, `*_SECRET`, or any credential file path from `dsh-home`.

## 4. LEAD TODO (files this agent does not own)

1. **Merge bundle rows.** Copy both `cordis.patch.yml` fragments into
   `packages/bundle-android-app/cordis.patch.yml` (row ids `sandbox`, `sandbox-android`,
   `sandbox-policy`, `android-shell`). Decide `fallback`: `strict` is spec-correct but
   makes every confined tool call fail on the current image; `app-uid` is the only mode
   that runs tools there and is explicitly `partial`.
2. **Session cwd / workspace root.** `sandbox-policy` uses the session's cwd, falling back
   to `workspaceRoot`; the host starts with cwd `paths.current` (runtime install dir).
   Patch row 3 in `packages/dsh-sandbox-android/cordis.patch.yml` covers session-less
   calls, but sessions created with the host cwd would make the runtime install tree the
   `workspace-write` boundary. Create `<filesDir>/workspaces/<id>` and `process.chdir()`
   (or pass `--cwd`) in `runtime-builder/android/host-bootstrap.mjs`; no Kotlin change
   needed if the bootstrap does it.
3. **`BASH_ENV` propagation.** `dsh-android-shell` exports `BASH_ENV` into the host
   process env, which `scrubbedParentEnv()` keeps (only `DSH_*`/secret-shaped names are
   dropped). Confirm on device that the spawned bash sources it; if a host strips it, add
   `BASH_ENV = <filesDir>/runtime/bash_env.sh` to `DshProcess.environment()` instead.
4. **Kotlin.** `linkTools()` deletes everything in `runtime-env/bin` before re-linking, so
   do not put shims there; `<filesDir>/runtime/shims` is used. Optional: add `patch` to
   `busyboxApplets` only if that busybox build actually ships it.
5. **Device probe record.** Paste the `landlock-run --probe` output and the `adb shell ps`
   output into `docs/acceptance/` with the task-07 entry.
6. **`DSH_ANDROID_SESSION`.** The `BASH_ENV` default unsets that name because it is the
   documented session-token variable; if the credential ships as a file/argv instead,
   update `DEFAULT_UNSET` in `packages/dsh-android-shell/src/index.ts`.
