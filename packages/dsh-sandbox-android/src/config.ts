/**
 * Plugin configuration for the Android sandbox provider.
 *
 * The host (`DshProcess.kt` on Android) already puts the app-private layout in
 * the environment: `HOME`/`DSH_HOME` point at `<appData>/dsh-home`. We derive
 * `<appData>` from it so the zero-config defaults are the safe ones:
 *
 *   workspacesRoot = <appData>/workspaces    (Agent workspaces)
 *   tempRoot       = <appData>/tmp           (private temp, replaces /tmp)
 *   launcherPath   = landlock-run            (symlink published by DshProcess)
 */

import path from 'node:path'

import { SandboxConfigError } from './contract.js'
import { assertPositiveTimeout, LAUNCHER_BIN } from './landlock.js'
import { FALLBACK_MODES, isFallbackMode, type FallbackMode } from './policy.js'
import { assertAppDataRoot, canonicalPath, validateAuxiliaryRoot } from './workspace.js'

export interface AndroidSandboxConfig {
  /** `<appData>` (Android `filesDir`). Derived from `DSH_HOME` by default. */
  appDataRoot?: string
  /** Credentials/config directory that must never become the workspace. */
  dshHome?: string
  /** Workspace ceiling; every `policy.workspaceRoot` must live inside it. */
  workspacesRoot?: string
  /** Dedicated writable temp directory (replaces upstream's hard-coded `/tmp`). */
  tempRoot?: string
  /** Tier-2 behaviour when Landlock is unusable. Default `strict` (fail closed). */
  fallback?: FallbackMode
  /** `landlock-run` binary: a bare name (PATH lookup) or an absolute path. */
  launcherPath?: string
  /** Bounded probe budget. Default 2000 ms. */
  probeTimeoutMs?: number
  /** How long a probe result may be reused. Default 300 000 ms; 0 = probe per call. */
  probeTtlMs?: number
  /** Extra writable roots granted in workspace-write (validated, never dsh-home). */
  additionalWritableRoots?: readonly string[]
  /** Only for a user-picked directory outside `<appData>/workspaces`. */
  allowOutsideWorkspacesRoot?: boolean
}

export interface ResolvedSandboxConfig {
  appDataRoot?: string
  dshHome: string
  workspacesRoot: string
  tempRoot: string
  fallback: FallbackMode
  launcherPath: string
  probeTimeoutMs: number
  probeTtlMs: number
  additionalWritableRoots: readonly string[]
  allowOutsideWorkspacesRoot: boolean
}

function optionalAbsolute(value: string | undefined, label: string): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.trim() === '') {
    throw new SandboxConfigError(`${label} must be a non-empty absolute path`)
  }
  if (!path.isAbsolute(value)) {
    throw new SandboxConfigError(`${label} must be an absolute path, received "${value}"`)
  }
  return path.resolve(value)
}

/**
 * Normalise and validate config. Throws `SandboxConfigError`
 * (code `SANDBOX_INVALID_CONFIG`) for programmer errors — misconfiguration must
 * fail at plugin start, not degrade into an unconfined run later.
 */
export function resolveSandboxConfig(config: AndroidSandboxConfig = {}, env: NodeJS.ProcessEnv = process.env): ResolvedSandboxConfig {
  if (typeof config !== 'object' || config === null) {
    throw new SandboxConfigError('sandbox-android config must be an object')
  }

  const fallback = config.fallback ?? 'strict'
  if (!isFallbackMode(fallback)) {
    throw new SandboxConfigError(
      `sandbox-android fallback must be one of ${FALLBACK_MODES.map((mode) => `"${mode}"`).join(', ')}, received ${JSON.stringify(fallback)}`,
    )
  }

  const probeTimeoutMs = config.probeTimeoutMs ?? 2000
  try {
    assertPositiveTimeout(probeTimeoutMs)
  } catch (error) {
    throw new SandboxConfigError(error instanceof Error ? error.message : String(error))
  }
  if (!Number.isInteger(probeTimeoutMs) || probeTimeoutMs > 60_000) {
    throw new SandboxConfigError('sandbox-android probeTimeoutMs must be an integer between 1 and 60000')
  }

  const probeTtlMs = config.probeTtlMs ?? 300_000
  if (!Number.isFinite(probeTtlMs) || probeTtlMs < 0) {
    throw new SandboxConfigError('sandbox-android probeTtlMs must be a non-negative finite number')
  }

  const explicitDshHome = optionalAbsolute(config.dshHome, 'sandbox-android dshHome')
  const envDshHome = optionalAbsolute(env['DSH_HOME'], 'DSH_HOME')
  const explicitAppData = optionalAbsolute(config.appDataRoot, 'sandbox-android appDataRoot')
  const envAppData = optionalAbsolute(env['DSH_APP_FILES_DIR'], 'DSH_APP_FILES_DIR')

  const configuredHome = explicitDshHome ?? envDshHome
  const configuredAppData = explicitAppData ?? envAppData
  if (configuredHome === undefined && configuredAppData === undefined) {
    throw new SandboxConfigError(
      'sandbox-android cannot locate the app data root: set appDataRoot, dshHome, or run inside the Android host that exports DSH_HOME',
    )
  }
  const appDataRoot = configuredAppData ?? path.dirname(configuredHome ?? path.sep)
  const dshHome = canonicalPath(configuredHome ?? path.join(appDataRoot, 'dsh-home'))
  assertAppDataRoot(appDataRoot, 'sandbox-android appDataRoot')
  const appData = appDataRoot

  const workspacesRoot = canonicalPath(
    optionalAbsolute(config.workspacesRoot, 'sandbox-android workspacesRoot') ?? path.join(appData, 'workspaces'),
  )
  const tempRoot = canonicalPath(optionalAbsolute(config.tempRoot, 'sandbox-android tempRoot') ?? path.join(appData, 'tmp'))

  // Both roots must stay outside the credentials directory, even before they exist.
  validateAuxiliaryRoot(workspacesRoot, { dshHome, subject: 'sandbox workspaces root', requireExists: false })
  validateAuxiliaryRoot(tempRoot, { dshHome, subject: 'sandbox temp directory', requireExists: false })

  const additionalWritableRoots = (config.additionalWritableRoots ?? []).map((root) =>
    canonicalPath(optionalAbsolute(root, 'sandbox-android additionalWritableRoots entry') ?? root),
  )
  for (const root of additionalWritableRoots) {
    validateAuxiliaryRoot(root, { dshHome, subject: 'additional writable directory', requireExists: false })
  }

  const launcherPath = config.launcherPath ?? env['DSH_LANDLOCK_RUN'] ?? LAUNCHER_BIN
  if (typeof launcherPath !== 'string' || launcherPath.trim() === '') {
    throw new SandboxConfigError('sandbox-android launcherPath must be a non-empty string')
  }
  if (launcherPath.includes('/') || launcherPath.includes('\\')) {
    if (!path.isAbsolute(launcherPath)) {
      throw new SandboxConfigError(`sandbox-android launcherPath must be absolute when it contains a separator, received "${launcherPath}"`)
    }
  }

  return {
    ...(appDataRoot === undefined ? {} : { appDataRoot }),
    dshHome,
    workspacesRoot,
    tempRoot,
    fallback,
    launcherPath,
    probeTimeoutMs,
    probeTtlMs,
    additionalWritableRoots,
    allowOutsideWorkspacesRoot: config.allowOutsideWorkspacesRoot === true,
  }
}
