/**
 * `BASH_ENV` fallback.
 *
 * If a device's SELinux policy denies executing symlinks that live in an
 * app-private directory, `bash` itself still starts (the upstream
 * `dsh-bash-sandbox` runs `bash -c <command>`), but the command's bare-name
 * tools (`rg`, busybox applets) may fail to resolve. `BASH_ENV` is sourced by
 * every non-interactive bash before the command, so this script can:
 *
 *  - put the shims/runtime directories back in front of `/system/bin`;
 *  - define shell-function fallbacks that exec the `libdsh_*.so` files by
 *    absolute path (the access that SELinux *does* allow);
 *  - scrub anything that must not leak into tool environments.
 *
 * The script is generated (not hand-edited) and only contains absolute paths.
 */

/** POSIX single-quote quoting: safe inside double quotes and for `eval`. */
export function shellQuote(value: string): string {
  if (typeof value !== 'string') throw new TypeError('shellQuote expects a string')
  if (value.includes('\0')) throw new TypeError('shellQuote rejects NUL bytes')
  return `'${value.replace(/'/g, `'\\''`)}'`
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
const TOOL_NAME = /^[a-z0-9][a-z0-9_-]*$/

export interface BashEnvOptions {
  /** PATH to export; appended after `$PATH` is preserved. */
  readonly path?: string | undefined
  readonly homeDir?: string | undefined
  readonly tempDir?: string | undefined
  /** Read-only directory holding `libdsh_*.so`. Required for fallbacks. */
  readonly nativeLibDir?: string | undefined
  /** Tools to expose as absolute-path shell functions when not on PATH. */
  readonly fallbackTools?: readonly string[] | undefined
  /** Environment variables to `unset` (e.g. a session token that must not leak). */
  readonly unsetNames?: readonly string[] | undefined
}

/**
 * Generate the `BASH_ENV` script body. Deterministic (no clock, no random),
 * so tests can compare exact strings.
 */
export function generateBashEnv(options: BashEnvOptions = {}): string {
  const lines: string[] = [
    '# @dsh-instant/dsh-android-shell: generated BASH_ENV fallback — do not edit.',
    '# Sourced by every non-interactive bash before the tool command runs.',
  ]

  if (options.path !== undefined) {
    if (!options.path.startsWith('/')) throw new TypeError('BASH_ENV path must be absolute')
    lines.push(`export PATH=${shellQuote(options.path)}:"\${PATH:-}"`)
  }
  if (options.homeDir !== undefined) lines.push(`export HOME=${shellQuote(options.homeDir)}`)
  if (options.tempDir !== undefined) {
    lines.push(`export TMPDIR=${shellQuote(options.tempDir)}`)
    lines.push(`export TMP=${shellQuote(options.tempDir)}`)
  }

  if (options.fallbackTools !== undefined && options.fallbackTools.length > 0) {
    if (options.nativeLibDir === undefined || !options.nativeLibDir.startsWith('/')) {
      throw new TypeError('BASH_ENV fallbacks require an absolute nativeLibDir')
    }
    lines.push('# SELinux fallback: exec the read-only binary directly when PATH lookup fails.')
    for (const tool of options.fallbackTools) {
      if (!TOOL_NAME.test(tool)) throw new TypeError(`invalid fallback tool name ${JSON.stringify(tool)}`)
      const binary = `${options.nativeLibDir}/libdsh_${tool.replace(/-/g, '_')}.so`
      lines.push(
        `if [ -x ${shellQuote(binary)} ] && ! command -v ${tool} >/dev/null 2>&1; then`,
        `  ${tool}() { ${shellQuote(binary)} "$@"; }`,
        'fi',
      )
    }
  }

  for (const unsetName of options.unsetNames ?? []) {
    if (!ENV_NAME.test(unsetName)) throw new TypeError(`invalid environment name ${JSON.stringify(unsetName)}`)
    lines.push(`unset ${unsetName}`)
  }
  return `${lines.join('\n')}\n`
}

export interface BashEnvFs {
  writeFile(file: string, contents: string): void
  chmod(file: string, mode: number): void
}

/** Write the script to `file` (mode 0600: it is app-private and per-install). */
export function writeBashEnv(file: string, options: BashEnvOptions, fs: BashEnvFs): string {
  if (!file.startsWith('/')) throw new TypeError('BASH_ENV file must be an absolute path')
  const script = generateBashEnv(options)
  fs.writeFile(file, script)
  fs.chmod(file, 0o600)
  return script
}
