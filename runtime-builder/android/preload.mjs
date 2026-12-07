/**
 * Android `--import` preload for the packaged DSH host process.
 *
 * Three things about the published `@deepseek-ai/dsh` tree cannot run unmodified
 * on this platform, and all three are fixed here without patching any upstream
 * file (the corresponding upstream changes are tracked in `docs/upstream-prs.md`,
 * so this file shrinks to nothing once they land):
 *
 * 1. `node-addon-require-builtin` only accepts an internal `require` that Node
 *    exposes behind `--expose-internals`. The packaged runtime always starts
 *    with that flag (see `DshProcess`), and the loader patch below is a faithful
 *    stand-in for the change upstream ships for app boot.
 * 2. `@deepseek-ai/node-addon-system` has no Android build. The native library
 *    directory carries `libdsh_system_addon.so` instead — a real NDK build of the
 *    same `flock(2)` binding — and the module hook routes the import there.
 * 3. `@vscode/ripgrep` only publishes darwin/win32/linux optional packages, so
 *    `import('@vscode/ripgrep')` throws `Could not find @vscode/ripgrep-android-arm64`
 *    even though `libdsh_rg.so` (and `runtime-env/bin/rg`) is bundled and executable.
 *    The hook redirects `@vscode/ripgrep` to the packaged `rg` binary path.
 *
 * It also works around Android SELinux refusing `link(2)` inside the app's
 * private storage: the session stores use hard links for atomic no-clobber
 * publication, which `COPYFILE_EXCL` reproduces exactly (`EEXIST` when the
 * target exists, never overwrite, content and metadata identical).
 *
 * Everything here is a no-op when the platform is not Android (and no explicit
 * `DSH_RIPGREP_PATH` override is set), so a desktop debug run still behaves
 * like plain upstream.
 */

import fs from 'node:fs'
import { createRequire, registerHooks, syncBuiltinESMExports } from 'node:module'
import { delimiter, join, resolve, sep } from 'node:path'
import { getSystemErrorName } from 'node:util'
import { androidSharp } from './sharp-shim.mjs'

/** Names the preload uses so a second evaluation stays side-effect free. */
const INSTALLED = Symbol.for('dsh.android.preload')
const FLOCK_BINDING = Symbol.for('dsh.android.flock')
const RIPGREP_PATH = Symbol.for('dsh.android.rgPath')
const SHARP_SHIM = Symbol.for('dsh.android.sharp')

/** Report through stderr only: stdout belongs to the host's startup protocol. */
function warn(message) {
  process.stderr.write(`[dsh-preload] ${message}\n`)
}

/**
 * Locate the bundled ripgrep executable on Android.
 *
 * Precedence:
 *  1. `DSH_RIPGREP_PATH` (explicit override / test hook)
 *  2. `<DSH_NATIVE_LIB_DIR>/libdsh_rg.so` (W^X-compliant native binary)
 *  3. `rg` on `PATH` (e.g. `runtime-env/bin/rg` symlinked to `libdsh_rg.so`)
 */
function resolveRipgrepPath(nativeLibraryDir) {
  const override = process.env.DSH_RIPGREP_PATH
  if (override !== undefined && override !== '' && fs.existsSync(override)) {
    return override
  }
  if (nativeLibraryDir !== undefined && nativeLibraryDir !== '') {
    const nativeRg = join(nativeLibraryDir, 'libdsh_rg.so')
    if (fs.existsSync(nativeRg)) return nativeRg
  }
  const pathEnv = process.env.PATH
  if (pathEnv !== undefined && pathEnv !== '') {
    for (const dir of pathEnv.split(delimiter)) {
      if (dir === '') continue
      const candidate = join(dir, 'rg')
      if (fs.existsSync(candidate)) return candidate
    }
  }
  return null
}

if (globalThis[INSTALLED] !== true) {
  globalThis[INSTALLED] = true
  const require_ = createRequire(import.meta.url)
  const Module = require_('node:module')

  // --- 1. Native library directory probes (flock + ripgrep) -----------------

  let flockBinding = null
  const nativeLibraryDir = process.env.DSH_NATIVE_LIB_DIR
  if (nativeLibraryDir !== undefined && nativeLibraryDir !== '') {
    const addonPath = join(nativeLibraryDir, 'libdsh_system_addon.so')
    try {
      const addon = { exports: {} }
      process.dlopen(addon, addonPath)
      if (typeof addon.exports?.tryLock === 'function') flockBinding = addon.exports
      else warn(`${addonPath} does not export tryLock`)
    } catch (error) {
      warn(`cannot load ${addonPath}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  const shouldInterceptRipgrep =
    process.platform === 'android' ||
    (process.env.DSH_RIPGREP_PATH !== undefined && process.env.DSH_RIPGREP_PATH !== '')
  const rgPath = shouldInterceptRipgrep ? resolveRipgrepPath(nativeLibraryDir) : null
  if (shouldInterceptRipgrep && rgPath === null) {
    warn('cannot locate bundled ripgrep binary (libdsh_rg.so or rg on PATH)')
  }

  // --- 2. CJS Module._load hooks (`node-addon-require-builtin`, ripgrep, sharp)

  const interceptBuiltinAddon = process.execArgv.includes('--expose-internals')
  const interceptRipgrep = rgPath !== null
  const interceptSharp =
    process.platform === 'android' || process.env.DSH_PRELOAD_TEST_SHARP === '1'
  if (interceptBuiltinAddon || interceptRipgrep || interceptSharp) {
    const originalLoad = Module._load
    Module._load = function loadWithAndroidOverrides(request, parent, isMain) {
      if (interceptBuiltinAddon && request === 'node-addon-require-builtin') {
        return {
          requireBuiltin(id) {
            return require_(id)
          },
          isAllowedInternalId() {
            return true
          },
        }
      }
      if (interceptRipgrep && request === '@vscode/ripgrep') {
        return { rgPath }
      }
      if (interceptSharp && request === 'sharp') {
        return androidSharp
      }
      return originalLoad.call(this, request, parent, isMain)
    }
  }

  // --- 3. ESM registerHooks (`node-addon-system/flock`, `@vscode/ripgrep`, `sharp`)

  const interceptFlock = process.platform === 'android' && flockBinding !== null
  if (interceptFlock) globalThis[FLOCK_BINDING] = flockBinding
  if (interceptRipgrep) globalThis[RIPGREP_PATH] = rgPath
  if (interceptSharp) globalThis[SHARP_SHIM] = androidSharp

  if ((interceptFlock || interceptRipgrep || interceptSharp) && typeof registerHooks === 'function') {
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (interceptFlock && specifier === '@deepseek-ai/node-addon-system/flock') {
          return { url: 'dsh-android-flock:module', shortCircuit: true }
        }
        if (interceptRipgrep && specifier === '@vscode/ripgrep') {
          return { url: 'dsh-android-ripgrep:module', shortCircuit: true }
        }
        if (interceptSharp && specifier === 'sharp') {
          return { url: 'dsh-android-sharp:module', shortCircuit: true }
        }
        return nextResolve(specifier, context)
      },
      load(url, context, nextLoad) {
        if (url === 'dsh-android-flock:module') {
          return {
            format: 'module',
            shortCircuit: true,
            source: `
import { getSystemErrorName } from 'node:util'
const binding = globalThis[Symbol.for('dsh.android.flock')]
/**
 * Take an exclusive, non-blocking flock on a file descriptor.
 * @param fd - descriptor to lock.
 */
export async function tryLockExclusive(fd) {
  const errno = await new Promise((resolve) => binding.tryLock(fd, resolve))
  if (errno === 0) return
  const code = getSystemErrorName(-errno)
  throw Object.assign(new Error(code + ': flock failed'), { code, errno, syscall: 'flock' })
}
`,
          }
        }
        if (url === 'dsh-android-ripgrep:module') {
          return {
            format: 'module',
            shortCircuit: true,
            source: `
export const rgPath = globalThis[Symbol.for('dsh.android.rgPath')]
export default { rgPath }
`,
          }
        }
        if (url === 'dsh-android-sharp:module') {
          return {
            format: 'module',
            shortCircuit: true,
            source: `
const sharp = globalThis[Symbol.for('dsh.android.sharp')]
export default sharp
`,
          }
        }
        return nextLoad(url, context)
      },
    })
  }

  // --- 4. `link(2)` and ancestor-dir `open(O_RDONLY)` fallbacks on Android --
  //
  // Android SELinux denies both:
  //   a) `link(2)` inside app-private storage (used by session & attachment stores
  //      for atomic no-clobber publication -> reproduced via `COPYFILE_EXCL`), and
  //   b) `open(O_RDONLY)` on system ancestor directories such as `/data/user/0`,
  //      `/data/user`, `/data`, `/` (mode 0711), which upstream `dsh-attachment-local`
  //      walks up to `/` inside `ensureDurableHome()` -> `syncDirectory()` when
  //      persisting uploaded `/file` attachments. Returning a no-op read-only
  //      handle strictly for unreadable ancestor directories of `DSH_HOME`/`HOME`
  //      lets durability walks complete while preserving real `EACCES` errors on
  //      all other paths.

  const enableFsWorkarounds =
    process.platform === 'android' || process.env.DSH_PRELOAD_TEST_FS === '1'

  if (enableFsWorkarounds) {
    const isDenied = (error) => error?.code === 'EACCES' || error?.code === 'EPERM'
    const isUnsupportedDirSync = (error) =>
      error?.code === 'EINVAL' || error?.code === 'EROFS' || isDenied(error)

    const linkSync = fs.linkSync.bind(fs)
    fs.linkSync = function androidLinkSync(existingPath, newPath) {
      try {
        return linkSync(existingPath, newPath)
      } catch (error) {
        if (!isDenied(error)) throw error
        fs.copyFileSync(existingPath, newPath, fs.constants.COPYFILE_EXCL)
      }
    }
    const link = fs.promises.link.bind(fs.promises)
    fs.promises.link = async function androidLink(existingPath, newPath) {
      try {
        return await link(existingPath, newPath)
      } catch (error) {
        if (!isDenied(error)) throw error
        await fs.promises.copyFile(existingPath, newPath, fs.constants.COPYFILE_EXCL)
      }
    }

    const isReadOnlyOpen = (flags) =>
      flags === undefined || flags === 'r' || flags === fs.constants.O_RDONLY

    const isStrictAncestorOfAppRoot = (targetPath) => {
      if (typeof targetPath !== 'string' && !(targetPath instanceof URL)) return false
      let resolvedTarget
      try {
        resolvedTarget = resolve(targetPath instanceof URL ? targetPath.pathname : targetPath)
      } catch {
        return false
      }
      const prefix = resolvedTarget.endsWith(sep) ? resolvedTarget : `${resolvedTarget}${sep}`
      const roots = [process.env.DSH_HOME, process.env.HOME].filter(
        (value) => typeof value === 'string' && value.length > 0,
      )
      for (const root of roots) {
        const resolvedRoot = resolve(root)
        if (resolvedRoot !== resolvedTarget && resolvedRoot.startsWith(prefix)) {
          return true
        }
      }
      return false
    }

    const noopDirSyncHandle = () => ({
      fd: -1,
      async sync() {},
      async datasync() {},
      async close() {},
      async [Symbol.asyncDispose]() {},
    })

    const originalOpen = fs.promises.open.bind(fs.promises)
    fs.promises.open = async function androidOpen(targetPath, flags, mode) {
      try {
        const handle = await originalOpen(targetPath, flags, mode)
        if (isReadOnlyOpen(flags) && typeof handle?.sync === 'function') {
          const originalSync = handle.sync.bind(handle)
          handle.sync = async function androidReadOnlySync() {
            try {
              return await originalSync()
            } catch (error) {
              if (!isUnsupportedDirSync(error)) throw error
            }
          }
        }
        return handle
      } catch (error) {
        if (isDenied(error) && isReadOnlyOpen(flags) && isStrictAncestorOfAppRoot(targetPath)) {
          return noopDirSyncHandle()
        }
        throw error
      }
    }

    syncBuiltinESMExports()
  }
}
