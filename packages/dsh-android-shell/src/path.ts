/**
 * PATH composition for the Android runtime.
 *
 * `DshProcess.kt` boots the host with
 * `PATH=<runtime-env/bin>:/system/bin:/system/xbin`, and `runtime-env/bin`
 * already holds the `libdsh_*.so` symlinks plus busybox applets. This module
 * keeps that ordering (never let `/system/bin` shadow `bash`/`rg`) and adds a
 * place for our own shims directory ahead of everything.
 *
 * Entries are absolute POSIX paths only: Android has no `C:\`, and a relative
 * PATH entry would let the cwd (which can be a workspace) shadow tools.
 */

export const ANDROID_SYSTEM_DIRS = ['/system/bin', '/system/xbin'] as const

export interface PathComposition {
  /** Shims directory, placed first when present. */
  readonly shimsDir?: string | undefined
  /** `runtime-env/bin` — `bash`, `rg`, `busybox`, `landlock-run` symlinks. */
  readonly runtimeBin?: string | undefined
  /** Extra absolute directories, after the runtime bin. */
  readonly extra?: readonly string[] | undefined
  /** Defaults to {@link ANDROID_SYSTEM_DIRS}. */
  readonly systemDirs?: readonly string[] | undefined
  /** The PATH we inherited from the host, appended (deduped) if useful. */
  readonly basePath?: string | undefined
}

export function splitPath(value: string | undefined): string[] {
  if (typeof value !== 'string') return []
  return value.split(':').filter((entry) => entry.length > 0)
}

function isValidEntry(entry: string): boolean {
  if (entry.length === 0) return false
  if (entry.includes('\0')) return false
  if (!entry.startsWith('/')) return false // absolute only: reject relative and Windows paths
  return true
}

/**
 * Build the `ctx.shell` PATH in priority order:
 * shims, runtime bin, extra dirs, `/system/bin`, `/system/xbin`, inherited PATH.
 * First occurrence wins; invalid (relative) entries are dropped.
 */
export function composeAndroidPath(input: PathComposition = {}): string {
  const ordered: string[] = []
  const push = (entry: string | undefined): void => {
    if (entry === undefined || !isValidEntry(entry)) return
    const normalised = entry.length > 1 && entry.endsWith('/') ? entry.replace(/\/+$/, '') : entry
    if (!ordered.includes(normalised)) ordered.push(normalised)
  }

  push(input.shimsDir)
  push(input.runtimeBin)
  for (const entry of input.extra ?? []) push(entry)
  for (const entry of input.systemDirs ?? ANDROID_SYSTEM_DIRS) push(entry)
  for (const entry of splitPath(input.basePath)) push(entry)
  return ordered.join(':')
}
