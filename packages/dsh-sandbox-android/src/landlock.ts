/**
 * Landlock probing and argv wrapping for Android.
 *
 * The launcher contract (`landlock-run`) comes from upstream
 * `native/system/docs/cli-contract.md`:
 *
 *   landlock-run [--ro <path>]... [--rw <path>]... -- <argv>...
 *   landlock-run --probe
 *
 * Probe output on success is exactly one stdout line, `landlock: fully enforced`
 * or `landlock: partially enforced (older ABI)`; every launcher-level failure
 * exits {@link LAUNCHER_FAILURE_EXIT} (125) with a `landlock-run: ` prefixed
 * stderr message. On Android the binary is shipped as `libdsh_landlock_run.so`
 * in `nativeLibraryDir` and exposed through a symlink named `landlock-run`.
 *
 * Divergence from upstream `dsh-sandbox-local` that is Android-specific and
 * deliberate: upstream grants `--rw /tmp`; Android has no `/tmp`, so the temp
 * root is injected from config (a dedicated private directory) instead.
 */

import { spawnSync } from 'node:child_process'

import type { RunnerFailureRule, SandboxPolicy } from './contract.js'

export type LandlockEnforcement = 'full' | 'partial' | 'unusable'

/** Upstream `LAUNCHER_BIN`. */
export const LAUNCHER_BIN = 'landlock-run' as const

/** Upstream `LAUNCHER_FAILURE_EXIT`: every launcher-level failure exits 125. */
export const LAUNCHER_FAILURE_EXIT = 125 as const

export const LANDLOCK_PROBE_ARGS = ['--probe'] as const

export const LANDLOCK_PROBE_LINES = {
  full: 'landlock: fully enforced',
  partial: 'landlock: partially enforced',
} as const

/** Upstream `DENIAL_SIGNATURES.landlock`. */
export const LANDLOCK_DENIAL_SIGNATURES: readonly string[] = ['permission denied']

/** Upstream `RUNNER_FAILURE_RULES.landlock`, mirrored verbatim. */
export const LANDLOCK_RUNNER_RULES: readonly RunnerFailureRule[] = [
  {
    allowedExitCodes: [LAUNCHER_FAILURE_EXIT],
    fatalSignatures: ['landlock-run: '],
    informationalLines: ['landlock-run: partial enforcement (older Landlock ABI)'],
  },
]

/** Same credential-shape rule upstream `subprocess` applies before spawning children. */
const SENSITIVE_ENV_PATTERN = /KEY|PASSWORD|SECRET|TOKEN/i

export interface ProbeSpawnResult {
  status: number | null
  signal?: NodeJS.Signals | null
  stdout?: string
  stderr?: string
  error?: Error
}

export type ProbeSpawn = (
  file: string,
  args: readonly string[],
  options: { timeoutMs: number; env: NodeJS.ProcessEnv },
) => ProbeSpawnResult

export interface ProbeOptions {
  /** Usually `landlock-run` (PATH lookup) or an absolute path to the launcher. */
  launcherPath: string
  /** Bounded probe budget in ms. Must be a positive finite number. */
  timeoutMs?: number
  /** Injectable spawn for unit tests; defaults to `node:child_process` spawnSync. */
  spawn?: ProbeSpawn
  /** Base environment; sanitised before it reaches the launcher. */
  env?: NodeJS.ProcessEnv
}

export interface ProbeResult {
  enforcement: LandlockEnforcement
  /** Truthful diagnostic: probe stdout/stderr or the spawn failure. */
  detail: string
  launcherPath: string
}

/**
 * Strip credential-shaped names and every `DSH_*` variable before executing the
 * launcher. The launcher needs no secrets, and the probe must never be a channel
 * that hands an API key to a child process.
 */
export function sanitizedProbeEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const sanitized: NodeJS.ProcessEnv = {}
  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) continue
    if (SENSITIVE_ENV_PATTERN.test(name)) continue
    if (name.toUpperCase().startsWith('DSH_')) continue
    sanitized[name] = value
  }
  return sanitized
}

export function assertPositiveTimeout(timeoutMs: number): number {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    // Upstream sandbox-local rejects this because spawnSync treats 0 as unbounded.
    throw new RangeError(`probe timeout must be a positive finite number of milliseconds, received ${timeoutMs}`)
  }
  return timeoutMs
}

const defaultSpawn: ProbeSpawn = (file, args, options) => {
  const result = spawnSync(file, [...args], {
    timeout: options.timeoutMs,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: options.env,
    // Never let a probe read stdin, and never inherit a shell.
    shell: false,
  })
  return {
    status: result.status,
    signal: result.signal,
    stdout: typeof result.stdout === 'string' ? result.stdout : '',
    stderr: typeof result.stderr === 'string' ? result.stderr : '',
    ...(result.error === undefined ? {} : { error: result.error }),
  }
}

function firstLine(text: string | undefined): string {
  const line = (text ?? '')
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .find((entry) => entry !== '')
  return line ?? '(no output)'
}

/**
 * Bounded, non-mutating Landlock probe.
 *
 * Truthfulness rules (task 07 §2.2 / §3): `full` only when the launcher itself
 * reports `landlock: fully enforced`; `partial` only for the launcher's explicit
 * older-ABI line; everything else is `unusable` — never optimistic.
 */
export function probeLandlock(options: ProbeOptions): ProbeResult {
  const launcherPath = options.launcherPath
  const timeoutMs = assertPositiveTimeout(options.timeoutMs ?? 2000)
  const env = sanitizedProbeEnv(options.env ?? process.env)
  const spawn = options.spawn ?? defaultSpawn

  let result: ProbeSpawnResult
  try {
    result = spawn(launcherPath, LANDLOCK_PROBE_ARGS, { timeoutMs, env })
  } catch (error) {
    return {
      enforcement: 'unusable',
      detail: `could not execute "${launcherPath}" (${error instanceof Error ? error.message : String(error)})`,
      launcherPath,
    }
  }

  if (result.error !== undefined) {
    return {
      enforcement: 'unusable',
      detail: `cannot start "${launcherPath}": ${result.error.message}`,
      launcherPath,
    }
  }
  if (result.status === null) {
    return {
      enforcement: 'unusable',
      detail: `probe did not exit within ${timeoutMs}ms (killed by ${result.signal ?? 'timeout'})`,
      launcherPath,
    }
  }
  if (result.status !== 0) {
    return {
      enforcement: 'unusable',
      detail: `probe exited with code ${result.status}: ${firstLine(result.stderr ?? result.stdout)}`,
      launcherPath,
    }
  }

  const stdout = result.stdout ?? ''
  if (stdout.includes(LANDLOCK_PROBE_LINES.partial)) {
    // The launcher prints this only for an older Landlock ABI; enforcement is partial.
    return { enforcement: 'partial', detail: firstLine(stdout), launcherPath }
  }
  if (stdout.includes(LANDLOCK_PROBE_LINES.full)) {
    return { enforcement: 'full', detail: firstLine(stdout), launcherPath }
  }
  return {
    enforcement: 'unusable',
    detail: `probe exited 0 but printed unrecognised output: ${firstLine(stdout)}`,
    launcherPath,
  }
}

export interface ConfineRoots {
  /** Canonical workspace root (the only directory writable in workspace-write). */
  workspaceRoot: string
  /** Dedicated private temp directory; replaces upstream's hardcoded `/tmp`. */
  tempRoot: string
  /** Extra writable directories, already validated. */
  additionalWritableRoots?: readonly string[]
  /** Defaults to `['/']` (read-only world). */
  readOnlyRoots?: readonly string[]
}

/** Upstream `grantArgs`: emit `--ro` first, then `--rw`, each path as one argv entry. */
export function grantArgs(readOnly: readonly string[], readWrite: readonly string[]): string[] {
  return [...readOnly.flatMap((root) => ['--ro', root]), ...readWrite.flatMap((root) => ['--rw', root])]
}

/**
 * Build the Landlock grant list for a policy.
 *
 * - `read-only`: `--ro /` plus `--rw /dev/null` (shells need a writable null
 *   device for redirections).
 * - `workspace-write`: the above plus `--rw <tempRoot> <workspaceRoot> [additional...]`.
 */
export function landlockGrantArgv(policy: Pick<SandboxPolicy, 'mode'>, roots: ConfineRoots): string[] {
  const readOnly = roots.readOnlyRoots ?? ['/']
  const readWrite: string[] = ['/dev/null']
  if (policy.mode === 'workspace-write') {
    readWrite.push(roots.tempRoot)
    readWrite.push(roots.workspaceRoot)
    readWrite.push(...(roots.additionalWritableRoots ?? []))
  }
  return grantArgs(readOnly, readWrite)
}

/** Wrap `argv` with the launcher. The `--` separator is mandatory by contract. */
export function wrapWithLandlock(
  argv: readonly string[],
  policy: Pick<SandboxPolicy, 'mode'>,
  roots: ConfineRoots,
  launcherPath: string = LAUNCHER_BIN,
): string[] {
  return [launcherPath, ...landlockGrantArgv(policy, roots), '--', ...argv]
}
