/**
 * `@dsh-instant/dsh-sandbox-android`: the `ctx.sandbox` provider for Android.
 *
 * Behaviour (task 07 §2.2):
 *  - Tier 1: `landlock-run --probe` on every (cached) start. If the launcher
 *    reports full or partial enforcement, `confine()` wraps the argv in
 *    `landlock-run --ro / --rw /dev/null [--rw <temp> <workspace> ...] -- ...`.
 *  - Tier 2: no Landlock. Configurable: `strict` (default) refuses with
 *    `SANDBOX_UNAVAILABLE`, `approval` refuses with an approval hint for the
 *    upstream escalation flow, `app-uid` opts into the App-UID-only boundary and
 *    reports `enforcement: 'partial'` — never `full`.
 *  - No path silently runs unconfined: an unknown tier cannot occur because
 *    {@link decideTier} is exhaustive, and `danger-full-access` is rejected
 *    rather than passed through.
 */

import { mkdirSync } from 'node:fs'

import type { AndroidSandboxConfig, ResolvedSandboxConfig } from './config.js'
import { resolveSandboxConfig } from './config.js'
import {
  SandboxInvalidRootError,
  SandboxModeError,
  SandboxUnavailableError,
  type ConfinedArgv,
  type SandboxExecutionPolicy,
  type SandboxPolicy,
  type SandboxProviderLike,
} from './contract.js'
import {
  LANDLOCK_DENIAL_SIGNATURES,
  LANDLOCK_RUNNER_RULES,
  probeLandlock,
  wrapWithLandlock,
  type ProbeResult,
  type ProbeSpawn,
} from './landlock.js'
import { decideTier, describeDecision, type FallbackMode, type Tier, type TierDecision } from './policy.js'
import { validateAuxiliaryRoot, validateWorkspaceRoot } from './workspace.js'

export interface SandboxProviderDeps {
  /** Injectable spawn for the Landlock probe (tests). */
  spawn?: ProbeSpawn
  /** Clock used by the probe-result TTL cache (tests). */
  now?: () => number
  /** Environment used for probe sanitisation and config defaults. */
  env?: NodeJS.ProcessEnv
  /** Injectable directory creation so tests never touch the real filesystem. */
  ensureDirectory?: (directory: string) => void
}

export interface SandboxReport {
  fallback: FallbackMode
  tier: Tier | 'unprobed'
  enforcement?: 'full' | 'partial'
  launcherPath: string
  probe?: ProbeResult
  detail: string
}

/** Reject `danger-full-access` (and anything non-string) at the provider seam. */
function assertConfinedMode(policy: SandboxPolicy): void {
  const mode: unknown = (policy as { mode?: unknown }).mode
  if (mode === 'danger-full-access') throw new SandboxModeError('danger-full-access')
  if (mode !== 'read-only' && mode !== 'workspace-write') {
    throw new SandboxModeError(String(mode))
  }
}

function assertArgv(argv: readonly string[]): void {
  if (!Array.isArray(argv) || argv.length === 0) {
    throw new TypeError('sandbox confine requires a non-empty argv array')
  }
  for (const entry of argv) {
    if (typeof entry !== 'string' || entry === '') {
      throw new TypeError('sandbox confine argv entries must be non-empty strings')
    }
    if (entry.includes('\0')) {
      throw new TypeError('sandbox confine argv entries must not contain NUL bytes')
    }
  }
}

function abortError(): Error {
  const error = new Error('sandbox confine aborted before execution')
  error.name = 'AbortError'
  return error
}

/** Helper (not inline) so TypeScript keeps re-checking after an `await`. */
function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

export class AndroidSandboxProvider implements SandboxProviderLike {
  readonly config: ResolvedSandboxConfig

  private readonly spawn: ProbeSpawn | undefined
  private readonly now: () => number
  private readonly env: NodeJS.ProcessEnv
  private readonly ensureDirectory: (directory: string) => void

  private cached: { at: number; result: ProbeResult } | undefined
  private inFlight: Promise<ProbeResult> | undefined
  private lastDecision: TierDecision | undefined
  private disposed = false

  constructor(config: AndroidSandboxConfig = {}, deps: SandboxProviderDeps = {}) {
    this.env = deps.env ?? process.env
    this.config = resolveSandboxConfig(config, this.env)
    this.spawn = deps.spawn
    this.now = deps.now ?? Date.now
    this.ensureDirectory =
      deps.ensureDirectory ??
      ((directory: string) => {
        mkdirSync(directory, { recursive: true })
      })
  }

  /** Create the private temp root. Workspaces are provisioned by the host UI. */
  prepare(): void {
    this.ensureDirectory(this.config.tempRoot)
    validateAuxiliaryRoot(this.config.tempRoot, {
      dshHome: this.config.dshHome,
      subject: 'sandbox temp directory',
    })
  }

  /** Probe result, cached for `probeTtlMs` (single-flight across concurrent calls). */
  probe(force = false): Promise<ProbeResult> {
    if (this.disposed) return Promise.reject(new Error('sandbox provider disposed'))
    const cached = this.cached
    if (!force && cached !== undefined && this.config.probeTtlMs > 0) {
      if (this.now() - cached.at < this.config.probeTtlMs) return Promise.resolve(cached.result)
    }
    if (this.inFlight !== undefined) return this.inFlight
    // spawnSync is intentionally synchronous and bounded by probeTimeoutMs: the
    // probe must finish before any command runs, and the launcher contract has
    // no async variant.
    const result = probeLandlock({
      launcherPath: this.config.launcherPath,
      timeoutMs: this.config.probeTimeoutMs,
      env: this.env,
      ...(this.spawn === undefined ? {} : { spawn: this.spawn }),
    })
    this.cached = { at: this.now(), result }
    this.inFlight = Promise.resolve(result).finally(() => {
      this.inFlight = undefined
    })
    return this.inFlight
  }

  async confine(argv: readonly string[], policy: SandboxPolicy, signal?: AbortSignal): Promise<ConfinedArgv> {
    if (isAborted(signal)) throw abortError()
    assertArgv(argv)
    if (typeof policy !== 'object' || policy === null) {
      throw new TypeError('sandbox confine requires a policy object')
    }
    assertConfinedMode(policy)

    // 1. Workspace: reject dsh-home and anything outside <appData>/workspaces.
    const workspace = validateWorkspaceRoot(policy.workspaceRoot, {
      dshHome: this.config.dshHome,
      workspacesRoot: this.config.workspacesRoot,
      allowOutsideWorkspacesRoot: this.config.allowOutsideWorkspacesRoot,
    })

    // 2. Additional roots: validated per call so a programmatic policy cannot
    //    widen the grant to credentials or an ancestor of the workspace.
    const additionalRoots = (policy.additionalWritableRoots ?? []).map((root) =>
      validateAuxiliaryRoot(root, {
        dshHome: this.config.dshHome,
        workspaceRoot: workspace.root,
        subject: 'additional writable directory',
      }),
    )

    // 3. Temp root: private, existing, outside dsh-home and outside the workspace.
    this.ensureDirectory(this.config.tempRoot)
    const tempRoot = validateAuxiliaryRoot(this.config.tempRoot, {
      dshHome: this.config.dshHome,
      workspaceRoot: workspace.root,
      subject: 'sandbox temp directory',
    })

    if (isAborted(signal)) throw abortError()

    const probe = await this.probe()
    if (isAborted(signal)) throw abortError()

    const decision = decideTier(probe, this.config.fallback)
    this.lastDecision = decision

    if (decision.tier === 'strict' || decision.tier === 'approval') {
      throw new SandboxUnavailableError(policy.mode, this.unavailableDetail(decision, policy))
    }

    if (decision.tier === 'app-uid') {
      // Explicit opt-in: only the Android app UID boundary applies. Enforcement is
      // partial and there are no kernel denial signatures to detect.
      return {
        argv: [...argv],
        enforcement: 'partial',
        denialSignatures: [],
        runnerFailureRules: [],
      }
    }

    // decision.tier === 'landlock' (enforcement is full|partial and never invented).
    const enforcement = decision.enforcement
    if (enforcement === undefined) {
      // Defensive: a landlock decision without enforcement must not pass as full.
      throw new SandboxUnavailableError(policy.mode, 'internal: landlock tier without enforcement level')
    }
    const wrapped = wrapWithLandlock(
      argv,
      policy,
      {
        workspaceRoot: workspace.root,
        tempRoot,
        ...(additionalRoots.length === 0 ? {} : { additionalWritableRoots: additionalRoots }),
      },
      this.config.launcherPath,
    )
    return {
      argv: wrapped,
      enforcement,
      denialSignatures: LANDLOCK_DENIAL_SIGNATURES,
      runnerFailureRules: LANDLOCK_RUNNER_RULES,
    }
  }

  /** Truthful snapshot for boot logs / diagnostics; never contains argv or env. */
  report(): SandboxReport {
    const decision = this.lastDecision
    const cached = this.cached
    if (decision !== undefined) {
      return {
        fallback: this.config.fallback,
        tier: decision.tier,
        ...(decision.enforcement === undefined ? {} : { enforcement: decision.enforcement }),
        launcherPath: this.config.launcherPath,
        probe: decision.probe,
        detail: describeDecision(decision, this.config.fallback),
      }
    }
    if (cached !== undefined) {
      const provisional = decideTier(cached.result, this.config.fallback)
      return {
        fallback: this.config.fallback,
        tier: provisional.tier,
        ...(provisional.enforcement === undefined ? {} : { enforcement: provisional.enforcement }),
        launcherPath: this.config.launcherPath,
        probe: cached.result,
        detail: describeDecision(provisional, this.config.fallback),
      }
    }
    return {
      fallback: this.config.fallback,
      tier: 'unprobed',
      launcherPath: this.config.launcherPath,
      detail: 'Landlock has not been probed yet (probe runs on the first confined command)',
    }
  }

  /** Validate a workspace without running a command (used by host/UI paths). */
  validateWorkspace(workspaceRoot: string): string {
    const policy: SandboxExecutionPolicy = { mode: 'read-only', workspaceRoot }
    const validated = validateWorkspaceRoot(policy.workspaceRoot, {
      dshHome: this.config.dshHome,
      workspacesRoot: this.config.workspacesRoot,
      allowOutsideWorkspacesRoot: this.config.allowOutsideWorkspacesRoot,
    })
    return validated.root
  }

  dispose(): void {
    this.disposed = true
    this.cached = undefined
    this.inFlight = undefined
    this.lastDecision = undefined
  }

  private unavailableDetail(decision: TierDecision, policy: SandboxPolicy): string {
    const strictHint =
      'Landlock is unusable on this device, so the requested mode cannot be enforced at kernel level. ' +
      'This is the configured fail-closed behaviour (sandbox-android fallback="strict"); ' +
      'set fallback="approval" to request danger-full-access approval, or fallback="app-uid" to accept the partial App-UID boundary.'
    const approvalHint =
      'Landlock is unusable on this device, so the requested mode cannot be enforced at kernel level. ' +
      'You may request danger-full-access with an explicit justification; the user will be asked to approve it.'
    const base = decision.tier === 'approval' ? approvalHint : strictHint
    return `${base} Probe: ${decision.probe.enforcement} (${decision.probe.detail}); mode=${policy.mode}.`
  }
}

/** Validate that a root is usable as a workspace; exported for host-side tests. */
export function assertWorkspaceRoot(provider: AndroidSandboxProvider, candidate: string): string {
  return provider.validateWorkspace(candidate)
}
