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
import { delimiter, join } from 'node:path'
import { getSystemErrorName } from 'node:util'

/** Names the preload uses so a second evaluation stays side-effect free. */
const INSTALLED = Symbol.for('dsh.android.preload')
const FLOCK_BINDING = Symbol.for('dsh.android.flock')
const RIPGREP_PATH = Symbol.for('dsh.android.rgPath')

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

  // --- 2. CJS Module._load hooks (`node-addon-require-builtin` & ripgrep) ---

  const interceptBuiltinAddon = process.execArgv.includes('--expose-internals')
  const interceptRipgrep = rgPath !== null
  if (interceptBuiltinAddon || interceptRipgrep) {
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
      return originalLoad.call(this, request, parent, isMain)
    }
  }

  // --- 3. ESM registerHooks (`node-addon-system/flock` & `@vscode/ripgrep`) -

  const interceptFlock = process.platform === 'android' && flockBinding !== null
  if (interceptFlock) globalThis[FLOCK_BINDING] = flockBinding
  if (interceptRipgrep) globalThis[RIPGREP_PATH] = rgPath

  if ((interceptFlock || interceptRipgrep) && typeof registerHooks === 'function') {
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (interceptFlock && specifier === '@deepseek-ai/node-addon-system/flock') {
          return { url: 'dsh-android-flock:module', shortCircuit: true }
        }
        if (interceptRipgrep && specifier === '@vscode/ripgrep') {
          return { url: 'dsh-android-ripgrep:module', shortCircuit: true }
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
        return nextLoad(url, context)
      },
    })
  }

  // --- 4. `link(2)` fallback for app-private storage ------------------------

  if (process.platform === 'android') {
    const isDenied = (error) => error?.code === 'EACCES' || error?.code === 'EPERM'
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
    syncBuiltinESMExports()
  }
}
