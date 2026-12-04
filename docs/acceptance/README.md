# Task 01 acceptance evidence

Every file in this directory is a captured run of the acceptance steps from
`docs/tasks/01-repo-scaffold-and-contracts.md`, produced on the development machine
(Windows 11, Node 26.9.0, pnpm 11.28.5, JDK 25.0.3, Android SDK platform 35,
Gradle 9.3.1 via wrapper).

| File | Command |
| --- | --- |
| `pnpm-install.log` | `pnpm install --frozen-lockfile` |
| `pnpm-typecheck.log` | `pnpm run typecheck` |
| `pnpm-test.log` | `pnpm run test` |
| `tooling-tests.log` | `pnpm run test:tooling` |
| `check-schemas.log` | `pnpm run check:schemas` |
| `check-workflows.log` | `pnpm run check:workflows` |
| `gradle-build.log` | `./gradlew :app:testArm64DebugUnitTest :app:assembleArm64Debug` |
| `apk-contents.log` | zip entry listing + `lib/<abi>/` scan of `app-arm64-debug.apk` |

Notes:

- `gradle-build.log` includes the 5 Kotlin `ProtocolContractTest` cases
  (`tests="5" failures="0"` in `app/build/test-results/testArm64DebugUnitTest/`).
- `apk-contents.log` records the APK sha256 and confirms the scaffold APK ships an
  empty `lib/` (the per-ABI `minSdk`/`abiFilters` split is already in place; native
  binaries arrive with the runtime bundle in task 02). CI treats empty `lib/` as a
  pass for this reason and fails on any ABI other than `arm64-v8a`.
- Local Gradle runs used `DSH_MAVEN_MIRRORS=1` because the machine sits behind the
  GFW; CI leaves it unset and resolves from the official repositories.
- The workflow-pin guard also runs against the repository itself, so the SHAs recorded
  in `check-workflows.log` are the same values CI verifies on every push.
