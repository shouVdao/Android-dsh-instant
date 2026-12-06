/**
 * `@dsh-instant/dsh-android-shell`: thin adaptation layer for the Android
 * runtime, **not** a `ctx.shell` provider.
 *
 * The upstream `dsh-bash-sandbox` provider already runs `bash -c <command>`
 * through a bare-name lookup, and `DshProcess.kt` already publishes
 * `bash`/`rg`/`busybox`/`landlock-run` as symlinks into `runtime-env/bin`
 * ahead of `/system/bin`. Re-implementing `ctx.shell` would duplicate the
 * upstream spill-file/timeout/background semantics, so this plugin only:
 *
 *  1. composes and validates the child PATH (shims first, `/system/bin` last);
 *  2. maintains a stable shims directory that survives `linkTools()` wiping
 *     `runtime-env/bin` on every host start;
 *  3. writes a `BASH_ENV` fallback for devices whose SELinux policy denies
 *     executing app-private symlinks (functions exec the `libdsh_*.so` files
 *     by absolute path instead).
 *
 * Everything is injectable so tests never touch a device filesystem.
 */

import { chmodSync, lstatSync, mkdirSync, readlinkSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { posix } from 'node:path'

import { generateBashEnv, writeBashEnv, type BashEnvFs, type BashEnvOptions } from './bashenv.js'
import { composeShellPath, defaultShimsDir, detectRuntimeFacts, verifyToolchain, type RuntimeFacts, type RuntimeIo } from './runtime.js'
import { ensureShimLinks, planShimLinks, type ShimFs, type ShimPlan, type ShimResult } from './shims.js'

export const name = 'android-shell'

/** No upstream service is injected: this plugin must mount even when the
 * sandbox/service rows are disabled or replaced. */
export const inject: readonly string[] = []

export interface AndroidShellConfig {
  /** `<appData>` = Android `filesDir`; derived from the host env when absent. */
  readonly appDataRoot?: string
  readonly shimsDir?: string
  readonly runtimeBin?: string
  readonly nativeLibDir?: string
  readonly systemDirs?: readonly string[]
  /** Create/replace symlinks at boot. Default true when a native lib dir exists. */
  readonly installShims?: boolean
  /** Where to write the `BASH_ENV` script. Default `<appData>/runtime/bash_env.sh`. */
  readonly bashEnvFile?: string
  /** Tools exposed as absolute-path functions when PATH lookup fails. Default `['rg']`. */
  readonly bashEnvFallbackTools?: readonly string[]
  /** Variables scrubbed by `BASH_ENV`. Default the Android session token names. */
  readonly unsetNames?: readonly string[]
  /** Export `BASH_ENV` into the host process env so children inherit it. Default true. */
  readonly exportBashEnv?: boolean
}

export interface AndroidShellLogger {
  info?(message: string): void
  warn?(message: string): void
}

export interface AndroidShellDeps {
  readonly env?: NodeJS.ProcessEnv
  readonly io?: RuntimeIo
  readonly shimFs?: ShimFs
  readonly bashEnvFs?: BashEnvFs
  readonly setEnv?: (name: string, value: string) => void
  readonly logger?: AndroidShellLogger
}

export interface ShellEnvironment {
  readonly facts: RuntimeFacts
  readonly path: string
  readonly toolchain: { present: readonly string[]; missing: readonly string[] }
  readonly shims?: ShimResult
  readonly bashEnv?: { file: string; script: string }
}

const DEFAULT_UNSET = ['DSH_ANDROID_SESSION'] as const

function appDataRoot(config: AndroidShellConfig, env: NodeJS.ProcessEnv): string {
  const explicit = config.appDataRoot ?? env['DSH_APP_FILES_DIR']
  if (explicit !== undefined) {
    if (!explicit.startsWith('/')) throw new TypeError(`appDataRoot must be absolute, received ${JSON.stringify(explicit)}`)
    return explicit
  }
  const home = env['DSH_HOME']
  if (home !== undefined && home.startsWith('/')) return posix.dirname(home)
  throw new TypeError(
    'android-shell cannot locate appDataRoot: set config.appDataRoot, or run inside the Android host that exports DSH_HOME/DSH_APP_FILES_DIR',
  )
}

function nodeShimFs(): ShimFs {
  return {
    mkdir: (directory) => void mkdirSync(directory, { recursive: true }),
    lstat: (link) => {
      try {
        return lstatSync(link)
      } catch {
        return undefined
      }
    },
    readlink: (link) => readlinkSync(link),
    symlink: (target, link) => symlinkSync(target, link),
    unlink: (link) => unlinkSync(link),
  }
}

function nodeBashEnvFs(): BashEnvFs {
  return {
    writeFile: (file, contents) => void writeFileSync(file, contents, { encoding: 'utf8' }),
    chmod: (file, mode) => void chmodSync(file, mode),
  }
}

/**
 * Detect facts, install shims and generate `BASH_ENV`. Returns the resulting
 * environment so callers (and tests) can inspect every decision.
 */
export function installShellEnvironment(config: AndroidShellConfig = {}, deps: AndroidShellDeps = {}): ShellEnvironment {
  const env = deps.env ?? process.env
  const root = appDataRoot(config, env)
  const shimsDir = config.shimsDir ?? defaultShimsDir(root)
  const io: RuntimeIo = deps.io ?? {
    env,
    exists: (candidate) => {
      try {
        return statSync(candidate).isFile()
      } catch {
        return false
      }
    },
  }

  const facts = detectRuntimeFacts(io, {
    shimsDir,
    ...(config.runtimeBin === undefined ? {} : { runtimeBin: config.runtimeBin }),
    ...(config.nativeLibDir === undefined ? {} : { nativeLibDir: config.nativeLibDir }),
    ...(config.systemDirs === undefined ? {} : { systemDirs: config.systemDirs }),
  })
  if (facts.nativeLibDir === undefined) {
    throw new TypeError('android-shell requires DSH_NATIVE_LIB_DIR (or config.nativeLibDir): no read-only toolchain to link')
  }

  const pathValue = composeShellPath(facts)
  const toolchain = verifyToolchain(facts)

  let shims: ShimResult | undefined
  if (config.installShims !== false) {
    const plan: ShimPlan[] = planShimLinks({ shimsDir, nativeLibDir: facts.nativeLibDir })
    shims = ensureShimLinks(plan, deps.shimFs ?? nodeShimFs())
  }

  const bashEnvOptions: BashEnvOptions = {
    path: pathValue,
    homeDir: env['HOME'],
    tempDir: env['TMPDIR'],
    nativeLibDir: facts.nativeLibDir,
    fallbackTools: config.bashEnvFallbackTools ?? ['rg'],
    unsetNames: config.unsetNames ?? DEFAULT_UNSET,
  }
  const bashEnvFile = config.bashEnvFile ?? posix.join(root, 'runtime', 'bash_env.sh')
  const bashEnv = { file: bashEnvFile, script: generateBashEnv(bashEnvOptions) }
  const bashEnvFs = deps.bashEnvFs ?? nodeBashEnvFs()
  writeBashEnv(bashEnvFile, bashEnvOptions, bashEnvFs)

  if (config.exportBashEnv !== false) {
    if (env['BASH_ENV'] !== undefined && env['BASH_ENV'] !== bashEnvFile) {
      deps.logger?.warn?.(`android-shell: keeping inherited BASH_ENV=${env['BASH_ENV']} (not overwriting with ${bashEnvFile})`)
    } else {
      const setEnv = deps.setEnv ?? ((key: string, value: string) => void (process.env[key] = value))
      setEnv('BASH_ENV', bashEnvFile)
    }
  }

  return {
    facts,
    path: pathValue,
    toolchain,
    ...(shims === undefined ? {} : { shims }),
    bashEnv,
  }
}

export interface ShellPluginContext {
  provide?(serviceName: string, value: unknown): unknown
  set?(serviceName: string, value: unknown): unknown
  logger?: AndroidShellLogger
}

/** Register the runtime facts as `android-shell` (cordis reflection layer). */
export function registerShell(ctx: ShellPluginContext, environment: ShellEnvironment): void {
  const service = {
    facts: environment.facts,
    path: environment.path,
    bashEnvFile: environment.bashEnv?.file,
    toolchain: environment.toolchain,
  }
  if (typeof ctx.provide === 'function') {
    ctx.provide('android-shell', service)
    return
  }
  if (typeof ctx.set === 'function') {
    ctx.set('android-shell', service)
    return
  }
  throw new TypeError('android-shell: the host context exposes neither ctx.provide nor ctx.set')
}

export function apply(ctx: ShellPluginContext, config: AndroidShellConfig = {}, deps: AndroidShellDeps = {}): void {
  const environment = installShellEnvironment(config, deps)
  registerShell(ctx, environment)
  const logger = deps.logger ?? ctx.logger
  const summary = `android-shell: PATH=${environment.path}; present=${environment.toolchain.present.join(',')}; missing=${environment.toolchain.missing.join(',') || 'none'}`
  logger?.info?.(summary)
  if (environment.toolchain.missing.length > 0) {
    logger?.warn?.(`android-shell: missing tools on disk: ${environment.toolchain.missing.join(', ')}`)
  }
  if (environment.shims !== undefined) {
    const { created, replaced } = environment.shims
    logger?.info?.(`android-shell: shims created=${created.length} replaced=${replaced.length}`)
  }
}

export default apply
