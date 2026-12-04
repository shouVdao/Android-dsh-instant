# DSH Instant

Thin Android shell that runs the DeepSeek Harness web front-end inside a WebView and
talks to a bundled Node runtime over a private, credential-gated IPC channel. The
contracts that make that possible are versioned, tested in TypeScript *and* Kotlin,
and consumed by the Android app without forking the upstream harness.

This repository is at scaffold stage: task 01 fixes the build, the protocol contracts
and the security baseline; runtime and bridge behaviour land in tasks 02/03.

## Layout

| Path | Purpose |
| --- | --- |
| `packages/android-protocol/` | Versioned JSON Schemas + pure TypeScript parsers for the capability IPC envelope, host-auth handshake and host registry |
| `android/` | Gradle 9.3.1 / AGP 9.1.0 project: single WebView activity scaffold, `arm64` (devices) and `x86_64` (emulator) flavors, Kotlin contract tests reading the mirrored schemas |
| `tooling/` | `sync-schemas` (schema mirror for Android tests) and `check-workflows` (CI pin/permission/timeout guard) |
| `docs/` | `architecture.md` (decisions D1–D8), `tasks/` specs, `upstream-prs.md`, `acceptance/` evidence for task 01 |
| `.github/workflows/ci.yml` | Contracts, workflow baseline and Android arm64 debug build |

## Requirements

- Node.js `^24.22.3 || >=26.13.1` and pnpm `11.28.5` (`packageManager` pins it)
- JDK 17+ (CI uses Temurin 25), Android SDK with platform 35
- A network that can reach Maven Central and Google Maven for the first Android build

## Commands

```bash
pnpm install               # workspace install (protocol package)
pnpm run typecheck         # strict TS, zero errors
pnpm run test              # protocol contract tests (vitest)
pnpm run check:schemas     # fail if the Android schema mirror drifted
pnpm run test:tooling      # workflow-pin checker tests
pnpm run check:workflows   # CI baseline: SHA pins, permissions, job timeouts
```

Android (from `android/`):

```bash
./gradlew :app:testArm64DebugUnitTest :app:assembleArm64Debug
```

The APK keeps the legacy `lib/<abi>/` layout (`useLegacyPackaging = true`) and the
`arm64` flavor is restricted to `arm64-v8a`; CI verifies the packaged native libs.

## Contracts

- `packages/android-protocol/schema/capability-ipc.schema.json` — JSON-lines request/response/error/event/cancel envelope, UUID or monotonic ids, 1 MiB frame budget.
- `packages/android-protocol/schema/host-auth.schema.json` — `starting` → `auth-credential` → `ready` / `fatal` / `shutdown` handshake; the credential never travels through argv, env or a plaintext file.
- `packages/android-protocol/schema/hosts.schema.json` — `local` / `direct` / `ssh-tunnel` / `custom` hosts, loopback tunnel range `127.0.1.0/24`, no inline token/cookie material.

Task 01 acceptance evidence lives in [`docs/acceptance/`](docs/acceptance/).
