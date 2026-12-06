/**
 * Shim directory maintenance (`<appData>/runtime/shims`).
 *
 * Why a second directory when `DshProcess.kt` already publishes symlinks into
 * `runtime-env/bin`? Because `linkTools()` starts with
 * `paths.envBin.listFiles()?.forEach { stale -> stale.delete() }` — it wipes
 * that directory on every host start. A shims directory outside
 * `runtime-env/bin` survives and lets us (a) add applets the Kotlin list
 * misses and (b) keep a place to point `BASH_ENV` fallbacks at.
 *
 * All links point at read-only `nativeLibraryDir` binaries, so executing them
 * satisfies Android W^X (no execve of app-private files).
 */

import path from 'node:path'

/** Binaries published by `DshProcess.kt` into `runtime-env/bin`. */
export const SHIM_SOURCES = {
  bash: 'libdsh_bash.so',
  rg: 'libdsh_rg.so',
  busybox: 'libdsh_busybox.so',
  'landlock-run': 'libdsh_landlock_run.so',
} as const

export type ShimBinary = keyof typeof SHIM_SOURCES

/**
 * Busybox applets the upstream shell tools call by bare name. Mirrors
 * `DshProcess.busyboxApplets` exactly (keep in sync; `patch` is deliberately
 * absent because this busybox build does not ship it).
 */
export const KNOWN_BUSYBOX_APPLETS: readonly string[] = [
  'sh',
  'tar',
  'grep',
  'sed',
  'awk',
  'find',
  'xargs',
  'ls',
  'cat',
  'mkdir',
  'rm',
  'cp',
  'mv',
  'chmod',
  'touch',
  'head',
  'tail',
  'wc',
  'sort',
  'uniq',
  'cut',
  'tr',
  'diff',
  'stat',
  'df',
  'du',
  'env',
  'sleep',
  'date',
  'sha256sum',
  'md5sum',
  'gzip',
  'unzip',
  'which',
  'mktemp',
  'dirname',
  'basename',
  'realpath',
  'seq',
  'od',
  'timeout',
  'printf',
  'expr',
  'id',
  'uname',
  'pwd',
  'echo',
  'test',
  'true',
  'false',
  'kill',
  'ps',
]

export interface ShimPlan {
  /** Executable name exposed on PATH. */
  readonly name: string
  /** Absolute symlink path created in the shims directory. */
  readonly link: string
  /** Absolute read-only binary the link points at. */
  readonly target: string
  readonly source: 'binary' | 'applet'
}

export interface ShimPlanInput {
  readonly shimsDir: string
  readonly nativeLibDir: string
  /** Defaults to {@link KNOWN_BUSYBOX_APPLETS}. */
  readonly applets?: readonly string[]
  /** Defaults to every {@link SHIM_SOURCES} entry. */
  readonly binaries?: readonly ShimBinary[]
}

const APPLET_NAME = /^[a-z][a-z0-9_]{0,31}$/

function assertAbsolute(value: string, label: string): void {
  if (typeof value !== 'string' || !path.isAbsolute(value)) {
    throw new TypeError(`${label} must be an absolute path, received ${JSON.stringify(value)}`)
  }
  if (value.includes('\0')) throw new TypeError(`${label} must not contain NUL bytes`)
}

/**
 * Compute the links to create. Binaries win over applets (so a busybox `sh`
 * never shadows `bash`), duplicates are dropped, and applet names are
 * validated as shell-safe identifiers.
 */
export function planShimLinks(input: ShimPlanInput): ShimPlan[] {
  assertAbsolute(input.shimsDir, 'shimsDir')
  assertAbsolute(input.nativeLibDir, 'nativeLibDir')

  const plans: ShimPlan[] = []
  const claimed = new Set<string>()
  const add = (name: string, target: string, source: 'binary' | 'applet'): void => {
    if (claimed.has(name)) return
    claimed.add(name)
    plans.push({ name, link: path.posix.join(input.shimsDir, name), target, source })
  }

  for (const binary of input.binaries ?? (Object.keys(SHIM_SOURCES) as ShimBinary[])) {
    const source = SHIM_SOURCES[binary]
    if (source === undefined) throw new TypeError(`unknown shim binary "${binary}"`)
    add(binary, path.posix.join(input.nativeLibDir, source), 'binary')
  }

  const busybox = path.posix.join(input.nativeLibDir, SHIM_SOURCES.busybox)
  for (const applet of input.applets ?? KNOWN_BUSYBOX_APPLETS) {
    if (!APPLET_NAME.test(applet)) {
      throw new TypeError(`invalid busybox applet name ${JSON.stringify(applet)}`)
    }
    // `busybox`/`bash`/`rg` would shadow the real binaries if linked as applets.
    if (claimed.has(applet)) continue
    add(applet, busybox, 'applet')
  }
  return plans
}

export interface ShimFs {
  mkdir(directory: string): void
  lstat(link: string): { isSymbolicLink(): boolean } | undefined
  readlink(link: string): string
  symlink(target: string, link: string): void
  unlink(link: string): void
}

export interface ShimResult {
  readonly created: string[]
  readonly replaced: string[]
  readonly kept: string[]
}

/**
 * Idempotently materialise `plans`. Existing correct links are kept, wrong or
 * non-link entries are replaced, everything else is created.
 */
export function ensureShimLinks(plans: readonly ShimPlan[], fs: ShimFs): ShimResult {
  const created: string[] = []
  const replaced: string[] = []
  const kept: string[] = []

  const directories = new Set(plans.map((plan) => path.posix.dirname(plan.link)))
  for (const directory of directories) fs.mkdir(directory)

  for (const plan of plans) {
    const stat = fs.lstat(plan.link)
    if (stat !== undefined && stat.isSymbolicLink() && fs.readlink(plan.link) === plan.target) {
      kept.push(plan.link)
      continue
    }
    if (stat !== undefined) {
      fs.unlink(plan.link)
      fs.symlink(plan.target, plan.link)
      replaced.push(plan.link)
      continue
    }
    fs.symlink(plan.target, plan.link)
    created.push(plan.link)
  }

  return { created, replaced, kept }
}
