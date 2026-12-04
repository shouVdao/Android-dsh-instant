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
- Task 03: WebView-side bridge client, cancellation propagation and the
  origin allow-list that this scaffold documents in
  `android/app/src/main/res/xml/network_security_config.xml`.
