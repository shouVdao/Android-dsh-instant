/**
 * Path canonicalisation and workspace validation for the Android sandbox provider.
 *
 * The single non-negotiable rule of task 07: the Agent workspace must be a
 * dedicated directory under `<appData>/workspaces/<id>/` and must never be
 * `dsh-home/` (credentials, `.env`, profile configuration) or inside it.
 * Validation runs at plugin start (config) and again on every `confine()` call,
 * because `sandbox-policy` can hand us a programmatically supplied workspace path.
 */

import { realpathSync, statSync } from 'node:fs'
import path from 'node:path'

import { SandboxConfigError, SandboxInvalidRootError } from './contract.js'

export interface RootValidationOptions {
  /** The DSH credentials/config directory that must never become a workspace. */
  dshHome: string
  /** `<appData>/workspaces`; when set, the workspace must live inside it. */
  workspacesRoot?: string
  /** Test/advanced escape hatch; still rejects dsh-home. Default false. */
  allowOutsideWorkspacesRoot?: boolean
  /** Default true: a non-existent workspace is an error (fail closed). */
  requireExists?: boolean
}

/** Resolve symlinks where possible; fall back to a lexical absolute path. */
export function canonicalPath(candidate: string): string {
  const absolute = path.resolve(candidate)
  try {
    return realpathSync.native(absolute)
  } catch {
    return absolute
  }
}

function comparisonKey(candidate: string): string {
  return process.platform === 'win32' ? candidate.toLowerCase() : candidate
}

/** Ceiling: is `child` the same as, or inside, `parent`? Purely lexical after resolution. */
export function isInside(child: string, parent: string): boolean {
  const from = comparisonKey(path.resolve(parent))
  const to = comparisonKey(path.resolve(child))
  if (from === to) return true
  const relative = path.relative(from, to)
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative)
}

function isDirectory(candidate: string): boolean {
  try {
    return statSync(candidate).isDirectory()
  } catch {
    return false
  }
}

export interface ValidatedWorkspace {
  /** Canonical (symlink-resolved) workspace root used for Landlock grants. */
  root: string
}

/**
 * Validate a candidate workspace root. Throws {@link SandboxInvalidRootError}
 * (code `SANDBOX_INVALID_ROOT`) with a human-readable reason.
 */
export function validateWorkspaceRoot(candidate: string, options: RootValidationOptions): ValidatedWorkspace {
  if (typeof candidate !== 'string' || candidate.trim() === '') {
    throw new SandboxInvalidRootError(String(candidate), 'path is empty', 'workspace root')
  }
  if (!path.isAbsolute(candidate)) {
    throw new SandboxInvalidRootError(candidate, 'path must be absolute', 'workspace root')
  }

  const lexical = path.resolve(candidate)
  if (lexical === path.parse(lexical).root) {
    throw new SandboxInvalidRootError(candidate, 'refusing the filesystem root as a workspace', 'workspace root')
  }

  const dshHome = canonicalPath(options.dshHome)
  const canonical = canonicalPath(lexical)

  if (isInside(lexical, dshHome) || isInside(canonical, dshHome)) {
    throw new SandboxInvalidRootError(
      candidate,
      `it is the DSH home / credentials directory ("${dshHome}") or inside it; credentials and profile configuration must never be the Agent workspace`,
      'workspace root',
    )
  }

  if (options.workspacesRoot !== undefined) {
    const workspacesRoot = canonicalPath(options.workspacesRoot)
    if (!isInside(lexical, workspacesRoot) && !isInside(canonical, workspacesRoot)) {
      if (options.allowOutsideWorkspacesRoot !== true) {
        throw new SandboxInvalidRootError(
          candidate,
          `it must live under the app workspace root "${workspacesRoot}" (set allowOutsideWorkspacesRoot only for a user-picked directory outside the app sandbox)`,
          'workspace root',
        )
      }
    }
  }

  if (options.requireExists !== false && !isDirectory(canonical)) {
    throw new SandboxInvalidRootError(candidate, 'directory does not exist', 'workspace root')
  }

  return { root: canonical }
}

/**
 * Validate an auxiliary writable root (additional writable directory or the
 * dedicated temp root). Auxiliary roots may not expose `dsh-home` and may not
 * swallow the workspace root (that would undo the workspace boundary).
 */
export function validateAuxiliaryRoot(
  candidate: string,
  options: { dshHome: string; workspaceRoot?: string; subject?: string; requireExists?: boolean },
): string {
  const subject = options.subject ?? 'additional writable directory'
  if (typeof candidate !== 'string' || candidate.trim() === '') {
    throw new SandboxInvalidRootError(String(candidate), 'path is empty', subject)
  }
  if (!path.isAbsolute(candidate)) {
    throw new SandboxInvalidRootError(candidate, 'path must be absolute', subject)
  }
  const lexical = path.resolve(candidate)
  const dshHome = canonicalPath(options.dshHome)
  const canonical = canonicalPath(lexical)

  if (isInside(lexical, dshHome) || isInside(canonical, dshHome)) {
    throw new SandboxInvalidRootError(
      candidate,
      `it is inside the DSH home / credentials directory "${dshHome}"`,
      subject,
    )
  }

  if (options.workspaceRoot !== undefined) {
    const workspace = canonicalPath(options.workspaceRoot)
    if (isInside(lexical, workspace) || isInside(canonical, workspace)) {
      throw new SandboxInvalidRootError(
        candidate,
        'it is inside the workspace root and therefore already writable',
        subject,
      )
    }
    if (isInside(workspace, canonical) || isInside(workspace, lexical)) {
      throw new SandboxInvalidRootError(
        candidate,
        'it contains the workspace root; grant the workspace itself instead of an ancestor',
        subject,
      )
    }
  }

  if (options.requireExists !== false && !isDirectory(canonical)) {
    throw new SandboxInvalidRootError(candidate, 'directory does not exist', subject)
  }

  return canonical
}

/** Guard used by config normalisation: app-data roots must be absolute and non-root. */
export function assertAppDataRoot(candidate: string, label: string): string {
  if (!path.isAbsolute(candidate)) {
    throw new SandboxConfigError(`${label} must be an absolute path, received "${candidate}"`)
  }
  const resolved = path.resolve(candidate)
  if (resolved === path.parse(resolved).root) {
    throw new SandboxConfigError(`${label} must not be the filesystem root`)
  }
  return resolved
}
