/**
 * Debug-only Spike preload hook (`--import`) simulating the two minimal upstream
 * Android PRs documented in docs/upstream-prs.md WITHOUT modifying any file in
 * upstream @deepseek-ai/dsh:
 *   1. Allow --expose-internals to satisfy `node-addon-require-builtin`
 *      (mirrors vendor/loader/src/internal.ts:110 for packages/boot/app-boot).
 *   2. Route `@deepseek-ai/node-addon-system/flock` on `android-arm64` to the
 *      NDK-compiled `libdsh_system_addon.so` inside `nativeLibraryDir` (real
 *      POSIX flock(2) syscall).
 */
import fs from 'node:fs';
import { createRequire, registerHooks, syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { getSystemErrorName } from 'node:util';

const req = createRequire(import.meta.url);
const Module = req('node:module');

// Load real NDK-compiled flock binding from nativeLibraryDir
let flockBinding = null;
const nativeLibDir = process.env.DSH_NATIVE_LIB_DIR;
if (nativeLibDir) {
  const addonPath = join(nativeLibDir, 'libdsh_system_addon.so');
  try {
    const mod = { exports: {} };
    process.dlopen(mod, addonPath);
    if (typeof mod.exports?.tryLock === 'function') {
      flockBinding = mod.exports;
    }
  } catch (err) {
    process.stderr.write(`[android-shim] failed to dlopen ${addonPath}: ${err?.message ?? err}\n`);
  }
}

// 1. Intercept CJS `require('node-addon-require-builtin')` when --expose-internals is active
if (process.execArgv.includes('--expose-internals')) {
  const origLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'node-addon-require-builtin') {
      return {
        requireBuiltin(id) {
          return req(id);
        },
        isAllowedInternalId() {
          return true;
        },
      };
    }
    return origLoad.apply(this, arguments);
  };
}

// 3. Fallback for Android SELinux `untrusted_app` denial of hardlink `link(2)` (EACCES)
//    (simulates upstream PR for dsh-session-persistence-{jsonl,sqlite} & dsh-attachment-local;
//     COPYFILE_EXCL preserves atomic EEXIST no-clobber semantics without hard links)
if (process.platform === 'android') {
  const origPromisesLink = fs.promises.link.bind(fs.promises);
  fs.promises.link = async function androidLinkFallback(existingPath, newPath) {
    try {
      return await origPromisesLink(existingPath, newPath);
    } catch (err) {
      if (err && (err.code === 'EACCES' || err.code === 'EPERM')) {
        await fs.promises.copyFile(existingPath, newPath, fs.constants.COPYFILE_EXCL);
        return;
      }
      throw err;
    }
  };
  const origLinkSync = fs.linkSync.bind(fs);
  fs.linkSync = function androidLinkSyncFallback(existingPath, newPath) {
    try {
      return origLinkSync(existingPath, newPath);
    } catch (err) {
      if (err && (err.code === 'EACCES' || err.code === 'EPERM')) {
        fs.copyFileSync(existingPath, newPath, fs.constants.COPYFILE_EXCL);
        return;
      }
      throw err;
    }
  };
  syncBuiltinESMExports();
}

// 2. Intercept ESM `@deepseek-ai/node-addon-system/flock` to use real Android flock(2) addon
if (process.platform === 'android' && flockBinding && typeof registerHooks === 'function') {
  globalThis.__DSH_ANDROID_FLOCK_BINDING__ = flockBinding;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === '@deepseek-ai/node-addon-system/flock') {
        return {
          url: 'dsh-android-flock:shim',
          shortCircuit: true,
        };
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url === 'dsh-android-flock:shim') {
        return {
          format: 'module',
          shortCircuit: true,
          source: `
import { getSystemErrorName } from 'node:util';
export async function tryLockExclusive(fd) {
  const binding = globalThis.__DSH_ANDROID_FLOCK_BINDING__;
  const errno = await new Promise((resolve) => binding.tryLock(fd, resolve));
  if (errno === 0) return;
  const code = getSystemErrorName(-errno);
  throw Object.assign(new Error(code + ': flock failed'), { code, errno, syscall: 'flock' });
}
`,
        };
      }
      return nextLoad(url, context);
    },
  });
}
