# Task 08 — Android capability seam: implementation notes

Status: **implemented and unit-tested; device verification pending (lead)**.
Per the acceptance rules in `docs/tasks/08-android-capability-seam.md` §5.2,
every adb/device step below is **unverified** — this task had no device access.

## What was built

| Area | Files | State |
| --- | --- | --- |
| Definition | `packages/dsh-android/src/{index,types,errors}.ts`, `test/errors.spec.ts` | typecheck + 5 tests green |
| Provider | `packages/dsh-android-bridge/src/{frames,transport,client,api,index}.ts`, `test/{fakes,client.spec,api.spec,plugin.spec}.ts` | typecheck + 23 tests green |
| Consumer | `packages/dsh-android-notifications/src/{index,types}.ts`, `test/notifications.spec.ts` | typecheck + 7 tests green |
| Kotlin | `android/app/src/main/java/dev/dshinstant/app/capability/*.kt` | `:app:compileArm64DebugKotlin` green; JVM unit tests for protocol + QR decoder |
| Manifest | `AndroidManifest.xml` (`VIBRATE`, capability activities/receiver) | compiles; exported flags reviewed |
| Gradle | `libs.versions.toml` + `app/build.gradle.kts` (`com.google.zxing:core:3.5.3`) | resolves from Maven Central when online |
| Patch fragment | `packages/dsh-android/cordis.patch.yml` | written for lead merge |

## Contract decisions

- Service name `android`; definition exports only types, `AndroidCapabilityError`,
  and the service/event-name constants. No `@deepseek-ai/*` imports in any of the
  three packages (structural context interfaces instead, matching
  `dsh-android-auth`).
- The capability channel is an app-private Unix socket:
  `filesDir/capability-ipc/capability.sock` (dir 0700 / socket 0600, peer-UID
  check via task-05 `HostAuthHandshake.bindPrivateUnixSocket`). The Kotlin host
  is the server; the Node bridge is the client. Path is passed as the
  non-secret `DSH_ANDROID_CAPABILITY_SOCKET` env var (or `config.socketPath`).
- Framing: JSON lines `{kind, protocolVersion:1, id, ...}`. Requests carry
  `method` (`^[a-z][a-zA-Z0-9]*(\.[a-z][a-zA-Z0-9]*)+$`), optional `params`,
  optional `timeoutMs`. The bridge never sends `response`/`error` and the host
  never receives them. One response or error per request; `cancel` frames abort
  in-flight work. Frame cap 1 MiB.
- Public error codes: `PERMISSION_DENIED | USER_CANCELLED | UNAVAILABLE |
  TIMEOUT | INVALID_URI | PAYLOAD_TOO_LARGE`. The Kotlin host adds
  `BAD_REQUEST` only for malformed frames (id null), mapped by the bridge to
  `UNAVAILABLE`-style protocol errors, never surfaced as a public code.
- Timeout handling: bridge timer (30 s default, per-call override) sends a
  `cancel` frame and rejects `TIMEOUT`; AbortSignal sends `cancel` and rejects
  `USER_CANCELLED`. Pending map and timers are cleared on response, abort,
  timeout, transport close, and plugin unload (`ctx.effect` cleanup calls the
  provided-service disposer and disposes the client).
- Kotlin server runs in the **main app process**, lazily started from
  `CapabilityRuntime.ensureStarted()` (share receiver, notification click, or
  the UI host activity). The Node runtime in `:host` connects to the same
  filesystem socket (same UID), so no cross-process binder is needed.
- UI-only methods (`files.pickDocument`, `files.pickDirectory`,
  `camera.scanQr`) require `CapabilityHostActivity` to be attached; otherwise
  they return `UNAVAILABLE` (`"foreground UI is not attached"`). Only one
  interactive request may be open at a time; concurrent requests fail with
  `UNAVAILABLE` instead of stacking system pickers.
- SAF picks are copied into `filesDir/capability-ipc/capability-picked/`
  (16 MiB default, 32 MiB hard cap); JS sees only app-private copies. Directory
  picks return the SAF `treeUri` plus a metadata record under the same dir.
- External shares (`ACTION_SEND`, `ACTION_SEND_MULTIPLE`, `ACTION_VIEW`) are
  validated by task-05 `SafeUriPolicy.validateExternalContentUri` (rejects
  `file://`, userInfo/`@`, unknown provider, own provider); accepted files are
  stream-copied into `filesDir/incoming-shares/` (8 files, 32 MiB total cap) and
  published as `share.received`. Rejections are silent: only
  `Log.w("DshShare", "share import failed")` (class of failure, no URI/text).
- Staged files expire after 24 h (`STAGED_TTL_MS`); cleanup runs on every
  pick/share.
- Notifications: channel `dsh_agent_events`; `onlyWhenBackground` defaults to
  true and is enforced in Kotlin (foreground → `{posted:false,
  suppressedBy:"foreground"}`); missing `POST_NOTIFICATIONS` →
  `suppressedBy:"permission-denied"`. Clicking a notification posts
  `notification.clicked` and opens `MainActivity` with
  `dev.dshinstant.app.extra.SESSION_ID`.
- QR: Camera2 preview + `com.google.zxing:core` decoding (no CameraX), so the
  only new dependency is a ~250 KB jar. Decoded text is never logged; back press
  → `USER_CANCELLED`, camera permission denial → `PERMISSION_DENIED`.

## Commands and results (actual)

```powershell
pnpm --filter @dsh-instant/dsh-android run typecheck        # exit 0
pnpm --filter @dsh-instant/dsh-android run test             # 1 file, 5 tests passed
pnpm --filter @dsh-instant/dsh-android-bridge run typecheck  # exit 0
pnpm --filter @dsh-instant/dsh-android-bridge run test       # 3 files, 23 tests passed
pnpm --filter @dsh-instant/dsh-android-notifications run typecheck  # exit 0
pnpm --filter @dsh-instant/dsh-android-notifications run test       # 1 file, 7 tests passed
cd android
.\gradlew.bat --no-daemon :app:compileArm64DebugKotlin     # BUILD SUCCESSFUL (warnings only)
.\gradlew.bat --no-daemon :app:testArm64DebugUnitTest --tests "dev.dshinstant.app.capability.*"
# BUILD SUCCESSFUL — 15 capability tests pass
.\gradlew.bat --no-daemon :app:testArm64DebugUnitTest
# 135 tests, 1 failed: AndroidProfileTest.recoveryReportsABrokenManifestInsteadOfSilentlyResettingIt
# (android/app/src/test/java/dev/dshinstant/app/runtime/, owned by another task;
#  not part of capability/, untouched here — recorded, not fixed, per task rules)
```

`pnpm` prints `Unsupported engine: wanted ... current v26.9.0` on every run; it
does not affect the results.

## LEAD TODO (files this task does not own)

1. **`shell/MainActivity.kt`** — start the channel and host the UI broker once
   per process (needed for SAF/QR):

   ```kotlin
   import dev.dshinstant.app.capability.CapabilityHostActivity
   import dev.dshinstant.app.capability.CapabilityRuntime

   // after the WebView / shell content is attached (onCreate):
   CapabilityRuntime.ensureStarted(applicationContext)
   ```

   **Final implementation deviation (2026-12-06, device-tested):** do *not*
   start `CapabilityHostActivity` at boot. A boot-time trampoline swallows the
   user's Back press and, once finished, breaks later requests with
   `foreground UI is not attached`. The shipped code instead calls
   `CapabilityRuntime.awaitUiBridge(context)` from `CapabilityHost.requireUiBridge()`,
   which lazily launches the trampoline on the first SAF/QR/pick request
   (`FLAG_ACTIVITY_NEW_TASK`, 25 ms polling, 1.5 s default wait) and the activity
   finishes itself after the request settles. `MainActivity` keeps only the
   `ensureStarted(applicationContext)` line.


2. **`runtime/DshHostService.kt`** (or wherever the Node child env is built) —
   pass the socket path. Do **not** call `ensureStarted` from the `:host`
   service: that would bind a second server and replace the main-process socket.

   ```kotlin
   import dev.dshinstant.app.capability.CapabilityRuntime

   val capabilitySocket = CapabilityRuntime.socketPath(applicationContext)
   // ProcessBuilder.environment()["DSH_ANDROID_CAPABILITY_SOCKET"] =
   //     capabilitySocket.absolutePath
   ```

3. **`packages/bundle-android-app/cordis.patch.yml`** — task 06 already inserts
   the three rows; the authoritative fragment is
   `packages/dsh-android/cordis.patch.yml` (bridge config is commented out; the
   env var is the default). Merge only if the ids/names drift.

4. **Session routing** — consume `dev.dshinstant.app.extra.SESSION_ID` from the
   notification-click intent in the shell, or listen for
   `android/notification-clicked` in JS. The Kotlin receiver already publishes
   the event before opening the activity.

5. Optional: move the scanner prompt/hint strings into
   `res/values/strings_android_capability.xml` (not required for this task;
   current literals are English only).

## Unverified / device steps (for the lead)

Run after `adb install` and a debug build. All are **unverified here**.

```powershell
# 0. permissions
adb shell pm grant dev.dshinstant.app android.permission.POST_NOTIFICATIONS
adb logcat -c

# 1. notification while backgrounded (onlyWhenBackground is enforced natively)
#    start a turn in the UI, press Home, let it finish, then:
adb shell cmd notification list
#    expect a dsh_agent_events notification; with the app in foreground the
#    consumer receives {posted:false, suppressedBy:"foreground"} instead.

# 2. notification click routes back
adb shell dumpsys notification --noredact | Select-String -SimpleMatch dsh
#    tap the notification (or: adb shell cmd notification ...); expect
#    android/notification-clicked plus MainActivity opened with SESSION_ID.

# 3. malicious share intents are silently rejected (no file, no event)
adb shell am start -a android.intent.action.SEND -t text/plain `
  --es android.intent.extra.TEXT "hello from adb" `
  -n dev.dshinstant.app/.capability.ShareReceiverActivity
adb shell am start -a android.intent.action.SEND -t image/png `
  --eu android.intent.extra.STREAM file:///data/local/tmp/evil.png `
  -n dev.dshinstant.app/.capability.ShareReceiverActivity
adb shell am start -a android.intent.action.VIEW `
  -d "content://evil.example/x@y" `
  -n dev.dshinstant.app/.capability.ShareReceiverActivity
adb shell run-as dev.dshinstant.app ls files/incoming-shares   # must stay empty for 2-4
adb logcat -d | Select-String -SimpleMatch "DshShare"          # only generic lines

# 4. .env never copied: share a file named secret123456... or inspect
adb shell run-as dev.dshinstant.app find files/incoming-shares -type f

# 5. 32 MiB cap: create a 40 MiB file, share it via a content:// provider;
#    expect silent rejection (no staged file).

# 6. SAF pick from Downloads (document + directory):
#    call ctx.android.files.pickDocument / pickDirectory from a scratch plugin;
#    expect an app-private copy under files/capability-ipc/capability-picked/.

# 7. QR scan: show a QR code, scan -> text; press Back -> USER_CANCELLED and
#    camera released (re-open works).

# 8. secret redaction: scan/type a URL containing secret123456, then
adb logcat -d | Select-String -SimpleMatch secret123456   # must print nothing

# 9. camera permission denial:
adb shell pm revoke dev.dshinstant.app android.permission.CAMERA
#    scan -> PERMISSION_DENIED, no crash/loop
adb logcat -d | Select-String -Pattern "FATAL EXCEPTION|AndroidRuntime"
```

## Kotlin tests

- `android/app/src/test/java/dev/dshinstant/app/capability/CapabilityProtocolTest.kt`
  — frame parsing/serialization, version/id/method/params/timeout rejections.
- `android/app/src/test/java/dev/dshinstant/app/capability/QrDecoderTest.kt`
  — encodes QR with ZXing, decodes, 90°/270° rotation and non-square round trip.

Result: `--tests "dev.dshinstant.app.capability.*"` → **BUILD SUCCESSFUL, 15 tests
passed** (11 protocol + 4 QR decoder). The full `:app:testArm64DebugUnitTest`
run is **135 tests, 1 failed** — the failure is
`AndroidProfileTest.recoveryReportsABrokenManifestInsteadOfSilentlyResettingIt`
in `android/app/src/test/java/dev/dshinstant/app/runtime/`, which is outside
`capability/` and not touched by this task; it is recorded here, not fixed.

## Risks / limitations

- `CapabilityHostActivity` must be hosted by the shell; without it SAF/QR are
  `UNAVAILABLE`. It is transparent and does not render UI of its own.
- Share events are published only to connected bridge clients; if the app is
  killed and a share starts the process without the Node host, files are staged
  but the event is not replayed later. Staged files remain until TTL cleanup.
- Foreground detection uses process importance (`getMyMemoryState`), a
  best-effort check; notification suppression is enforced there, not in JS.
- Camera2 orientation mapping is derived from sensor orientation and display
  rotation; exotic devices may need a rotation offset tweak.
- No device run, no adb, no lint. Never verified: notification rendering,
  PendingIntent click, external share end-to-end, QR hardware path, permission
  dialogs, 32 MiB cap under a real provider.
