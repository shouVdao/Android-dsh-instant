/**
 * Android `--import` preload for the packaged DSH host process.
 *
 * Two things about the published `@deepseek-ai/dsh` tree cannot run unmodified
 * on this platform, and both are fixed here without patching any upstream file
 * (the corresponding upstream changes are tracked in `docs/upstream-prs.md`, so
 * this file shrinks to nothing once they land):
 *
 * 1. `node-addon-require-builtin` only accepts an internal `require` that Node
 *    exposes behind `--expose-internals`. The packaged runtime always starts
 *    with that flag (see `DshProcess`), and the loader patch below is a faithful
 *    stand-in for the change upstream ships for app boot.
 * 2. `@deepseek-ai/node-addon-system` has no Android build. The native library
 *    directory carries `libdsh_system_addon.so` instead — a real NDK build of the
 *    same `flock(2)` binding — and the module hook routes the import there.
 *
 * It also works around Android SELinux refusing `link(2)` inside the app's
 * private storage: the session stores use hard links for atomic no-clobber
 * publication, which `COPYFILE_EXCL` reproduces exactly (`EEXIST` when the
 * target exists, never overwrite, content and metadata identical).
 *
 * Everything here is a no-op when the platform is not Android or when the
 * native addon is absent, so a desktop debug run still behaves like plain
 * upstream.
 */

import fs from 'node:fs'
import { createRequire, registerHooks, syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { getSystemErrorName } from 'node:util'

/** Names the preload uses so a second evaluation stays side-effect free. */
const INSTALLED = Symbol.for('dsh.android.preload')
const FLOCK_BINDING = Symbol.for('dsh.android.flock')

/** Report through stderr only: stdout belongs to the host's startup protocol. */
function warn(message) {
  process.stderr.write(`[dsh-preload] ${message}\n`)
}

if (globalThis[INSTALLED] !== true) {
  globalThis[INSTALLED] = true
  const require_ = createRequire(import.meta.url)
  const Module = require_('node:module')

  // --- 1. `node-addon-require-builtin` behind `--expose-internals` ----------

  if (process.execArgv.includes('--expose-internals')) {
    const originalLoad = Module._load
    Module._load = function loadWithBuiltinAddon(request, parent, isMain) {
      if (request === 'node-addon-require-builtin') {
        return {
          requireBuiltin(id) {
            return require_(id)
          },
          isAllowedInternalId() {
            return true
          },
        }
      }
      return originalLoad.call(this, request, parent, isMain)
    }
  }

  // --- 2. The flock binding from the native library directory ---------------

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

  if (process.platform === 'android' && flockBinding !== null && typeof registerHooks === 'function') {
    globalThis[FLOCK_BINDING] = flockBinding
    registerHooks({
      resolve(specifier, context, nextResolve) {
        if (specifier === '@deepseek-ai/node-addon-system/flock') {
          return { url: 'dsh-android-flock:module', shortCircuit: true }
        }
        return nextResolve(specifier, context)
      },
      load(url, context, nextLoad) {
        if (url !== 'dsh-android-flock:module') return nextLoad(url, context)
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
      },
    })
  }

  // --- 3. `link(2)` fallback for app-private storage ------------------------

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
