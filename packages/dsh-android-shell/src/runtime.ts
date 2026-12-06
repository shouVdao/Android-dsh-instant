/**
 * Runtime fact detection for the Android shell.
 *
 * The host exports `DSH_NATIVE_LIB_DIR` and `DSH_RUNTIME_DIR`, and PATH is
 * `<runtime-env/bin>:/system/bin:/system/xbin` (see `DshProcess.kt`). This
 * module turns that into absolute tool paths the rest of the plugin can use,
 * without assuming a literal `/bin/bash` or a host-installed `rg`.
 */

import path from 'node:path'

import { composeAndroidPath, splitPath, ANDROID_SYSTEM_DIRS } from './path.js'

export interface RuntimeIo {
  readonly env: NodeJS.ProcessEnv
  exists(candidate: string): boolean
  isDirectory?(candidate: string): boolean
}

export interface RuntimeOverrides {
  readonly runtimeBin?: string
  readonly nativeLibDir?: string
  readonly shimsDir?: string
  readonly systemDirs?: readonly string[]
}

export interface RuntimeFacts {
  readonly runtimeBin?: string | undefined
  readonly nativeLibDir?: string | undefined
  readonly shimsDir?: string | undefined
  readonly bash?: string | undefined
  readonly rg?: string | undefined
  readonly busybox?: string | undefined
  readonly landlockRun?: string | undefined
  readonly systemDirs: readonly string[]
}

export interface ToolchainCheck {
  readonly present: readonly string[]
  readonly missing: readonly string[]
}

function absolute(value: string | undefined, label: string): string | undefined {
  if (value === undefined) return undefined
  if (!path.posix.isAbsolute(value)) throw new TypeError(`${label} must be an absolute path, received ${JSON.stringify(value)}`)
  return value
}

/**
 * Find `runtime-env/bin`: override, explicit env, a PATH entry that looks like
 * it, then `<DSH_RUNTIME_DIR>/<...>/bin` if it exists.
 */
export function findRuntimeBin(io: RuntimeIo, override?: string): string | undefined {
  const direct = absolute(override ?? io.env['DSH_RUNTIME_ENV_BIN'], 'runtimeBin')
  if (direct !== undefined) return direct

  for (const entry of splitPath(io.env['PATH'])) {
    if (/runtime-env[\\/]bin$/.test(entry) || /runtime[\\/]env[\\/]bin$/.test(entry)) return entry
  }
  const runtimeDir = io.env['DSH_RUNTIME_DIR']
  if (runtimeDir !== undefined && path.posix.isAbsolute(runtimeDir)) {
    const candidate = path.posix.join(runtimeDir, 'runtime-env', 'bin')
    if (io.exists(candidate)) return candidate
  }
  return undefined
}

export function detectRuntimeFacts(io: RuntimeIo, overrides: RuntimeOverrides = {}): RuntimeFacts {
  const runtimeBin = findRuntimeBin(io, overrides.runtimeBin)
  const nativeLibDir = absolute(overrides.nativeLibDir ?? io.env['DSH_NATIVE_LIB_DIR'], 'nativeLibDir')
  const shimsDir = absolute(overrides.shimsDir ?? io.env['DSH_SHELL_SHIMS_DIR'], 'shimsDir')

  const tool = (name: string, library: string): string | undefined => {
    if (runtimeBin !== undefined) {
      const candidate = path.posix.join(runtimeBin, name)
      if (io.exists(candidate)) return candidate
    }
    if (nativeLibDir !== undefined) {
      const candidate = path.posix.join(nativeLibDir, library)
      if (io.exists(candidate)) return candidate
    }
    return undefined
  }

  return {
    ...(runtimeBin === undefined ? {} : { runtimeBin }),
    ...(nativeLibDir === undefined ? {} : { nativeLibDir }),
    ...(shimsDir === undefined ? {} : { shimsDir }),
    bash: tool('bash', 'libdsh_bash.so'),
    rg: tool('rg', 'libdsh_rg.so'),
    busybox: tool('busybox', 'libdsh_busybox.so'),
    landlockRun: runtimeBin === undefined ? undefined : tool('landlock-run', 'libdsh_landlock_run.so'),
    systemDirs: overrides.systemDirs ?? ANDROID_SYSTEM_DIRS,
  }
}

/** PATH for the child, derived from the detected facts. */
export function composeShellPath(facts: RuntimeFacts, extra: readonly string[] = []): string {
  return composeAndroidPath({
    shimsDir: facts.shimsDir,
    runtimeBin: facts.runtimeBin,
    extra,
    systemDirs: facts.systemDirs,
  })
}

/** Which of bash/rg/busybox/landlock-run are executable on disk. */
export function verifyToolchain(facts: RuntimeFacts): ToolchainCheck {
  const present: string[] = []
  const missing: string[] = []
  const entries: ReadonlyArray<readonly [string, string | undefined]> = [
    ['bash', facts.bash],
    ['rg', facts.rg],
    ['busybox', facts.busybox],
    ['landlock-run', facts.landlockRun],
  ]
  for (const [name, resolved] of entries) {
    if (resolved === undefined) missing.push(name)
    else present.push(name)
  }
  return { present, missing }
}

/**
 * Recognise the failure modes that mean "the symlink is not executable here"
 * rather than "the command itself failed": SELinux EACCES, exit 126/127 from
 * bash, or an explicit `cannot execute` message.
 */
export function isExecDenial(text: string): boolean {
  if (typeof text !== 'string' || text.trim() === '') return false
  return /EACCES|permission denied|cannot execute|exec format error|not executable|\[exit code: 126\]|\(exit 126\)/i.test(text)
}

/** Default per-install shims directory: `<appData>/runtime/shims`. */
export function defaultShimsDir(appDataRoot: string): string {
  if (!path.posix.isAbsolute(appDataRoot)) throw new TypeError('appDataRoot must be absolute')
  return path.posix.join(appDataRoot, 'runtime', 'shims')
}
