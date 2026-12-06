/**
 * Structural mirror of the upstream `@deepseek-ai/dsh-sandbox` Service Definition
 * (`packages/sandbox/sandbox/src/index.ts` in deepseek-harness 0.2.3-alpha.3).
 *
 * The host mounts out-of-tree plugins structurally (no `@deepseek-ai/*` import is
 * available in this repository), so the provider must satisfy this shape exactly.
 * Keep this file free of runtime upstream imports: it is the contract, not a fork.
 *
 * VERIFIED AGAINST upstream 0.2.3-alpha.3: type/member names, error message text,
 * `SANDBOX_UNAVAILABLE`, `SANDBOX_INVALID_ROOT`, and the `ConfinedArgv` field set.
 */

/** Upstream `SandboxMode`. */
export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'

/** Upstream `ConfinedSandboxMode`: the only modes a provider may confine. */
export type ConfinedSandboxMode = Exclude<SandboxMode, 'danger-full-access'>

/** How strongly the backend enforces the policy. `full` = kernel-level. */
export type SandboxEnforcement = 'full' | 'partial'

/** Upstream `SandboxExecutionPolicy` (never confined; passed through to tools). */
export interface SandboxExecutionPolicy {
  mode: SandboxMode
  workspaceRoot: string
  additionalWritableRoots?: readonly string[]
  sessionId?: string
}

/** Upstream `SandboxPolicy`: what `confine()` receives. */
export interface SandboxPolicy extends SandboxExecutionPolicy {
  mode: ConfinedSandboxMode
}

/** Upstream `RunnerFailureRule`: lets consumers classify launcher-level failures. */
export interface RunnerFailureRule {
  allowedExitCodes?: readonly number[]
  fatalSignatures: readonly string[]
  informationalLines?: readonly string[]
}

/** Upstream `ConfinedArgv`. */
export interface ConfinedArgv {
  argv: string[]
  enforcement: SandboxEnforcement
  denialSignatures: readonly string[]
  runnerFailureRules: readonly RunnerFailureRule[]
}

/** Upstream error code for "asked for a sandbox but no backend can enforce it". */
export const SANDBOX_UNAVAILABLE = 'SANDBOX_UNAVAILABLE' as const

/** Upstream error code for an invalid workspace/additional root. */
export const SANDBOX_INVALID_ROOT = 'SANDBOX_INVALID_ROOT' as const

/** Local-only code: the consumer asked the provider for `danger-full-access`. */
export const SANDBOX_INVALID_MODE = 'SANDBOX_INVALID_MODE' as const

/** Local-only code: the plugin config itself is unusable. */
export const SANDBOX_INVALID_CONFIG = 'SANDBOX_INVALID_CONFIG' as const

/**
 * Mirrors upstream `SandboxUnavailableError` (same name, same `code`, same wording).
 * Consumers such as `dsh-bash-sandbox` match on `code`/`name` to trigger the
 * approval-escalation flow, so the message must stay recognisably upstream-shaped.
 */
export class SandboxUnavailableError extends Error {
  readonly code = SANDBOX_UNAVAILABLE

  constructor(
    readonly mode: ConfinedSandboxMode,
    detail?: string,
  ) {
    super(
      `sandbox mode "${mode}" is requested but no sandbox backend is usable on this host; refusing to run the command unconfined. Install bubblewrap or run a Landlock-enforcing kernel (Linux), ensure sandbox-exec is usable (macOS), or ensure the ACL restricted-token runner can start (Windows) — otherwise switch the consumer to danger-full-access.` +
        (detail === undefined ? '' : ` Runner failure: ${detail}`),
    )
    this.name = 'SandboxUnavailableError'
  }
}

/** Mirrors upstream `SandboxInvalidRootError` (`code: SANDBOX_INVALID_ROOT`). */
export class SandboxInvalidRootError extends Error {
  readonly code = SANDBOX_INVALID_ROOT

  constructor(
    readonly path: string,
    readonly detail: string,
    readonly subject: string = 'additional writable directory',
  ) {
    super(`${subject} "${path}" is invalid: ${detail}`)
    this.name = 'SandboxInvalidRootError'
  }
}

/** Local-only: defensive rejection of `danger-full-access` at the provider seam. */
export class SandboxModeError extends Error {
  readonly code = SANDBOX_INVALID_MODE

  constructor(readonly mode: string) {
    super(
      `the Android sandbox provider only confines read-only/workspace-write; received mode "${mode}". ` +
        'danger-full-access must be handled by the consumer (dsh-bash-sandbox bypasses the provider), never silently passed through.',
    )
    this.name = 'SandboxModeError'
  }
}

/** Local-only: invalid plugin configuration (path outside the app sandbox, etc.). */
export class SandboxConfigError extends Error {
  readonly code = SANDBOX_INVALID_CONFIG

  constructor(message: string) {
    super(message)
    this.name = 'SandboxConfigError'
  }
}

/**
 * The slice of upstream `SandboxProvider` we implement. Upstream's class extends
 * `Service`; the host only ever calls `confine`, so structural typing is enough.
 */
export interface SandboxProviderLike {
  confine(argv: readonly string[], policy: SandboxPolicy, signal?: AbortSignal): Promise<ConfinedArgv>
}

/** Cordis context surface used by the plugin (reflect layer `provide`/`set`). */
export interface ServiceRegistryLike {
  provide?: (name: string, value: unknown) => unknown
  set?: (name: string, value: unknown) => unknown
}
