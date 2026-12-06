import { describe, expect, it } from 'vitest'

import {
  composeShellPath,
  defaultShimsDir,
  detectRuntimeFacts,
  findRuntimeBin,
  isExecDenial,
  verifyToolchain,
  type RuntimeIo,
} from '../src/runtime.js'

const BIN = '/files/runtime-env/bin'
const LIBS = '/data/app/lib/arm64'

function io(env: NodeJS.ProcessEnv, files: readonly string[]): RuntimeIo {
  const set = new Set(files)
  return { env, exists: (candidate) => set.has(candidate) }
}

describe('findRuntimeBin', () => {
  it('prefers an explicit override, then a PATH entry ending in runtime-env/bin', () => {
    const facts = io({ PATH: `/usr/bin:${BIN}:/system/bin` }, [BIN])
    expect(findRuntimeBin(facts, '/custom/bin')).toBe('/custom/bin')
    expect(findRuntimeBin(facts)).toBe(BIN)
  })

  it('falls back to <DSH_RUNTIME_DIR>/runtime-env/bin when it exists', () => {
    expect(findRuntimeBin(io({ DSH_RUNTIME_DIR: '/files/runtime/current' }, [`/files/runtime/current/runtime-env/bin`]))).toBe(
      '/files/runtime/current/runtime-env/bin',
    )
  })

  it('returns undefined when nothing matches and rejects relative overrides', () => {
    expect(findRuntimeBin(io({ PATH: '/system/bin' }, []))).toBeUndefined()
    expect(() => findRuntimeBin(io({}, []), 'relative/bin')).toThrowError(/absolute/)
  })
})

describe('detectRuntimeFacts', () => {
  it('resolves tools through runtime-env/bin and falls back to nativeLibraryDir', () => {
    const facts = detectRuntimeFacts(io({ PATH: `${BIN}:/system/bin`, DSH_NATIVE_LIB_DIR: LIBS }, [`${BIN}/bash`, `${LIBS}/libdsh_rg.so`]))
    expect(facts.runtimeBin).toBe(BIN)
    expect(facts.nativeLibDir).toBe(LIBS)
    expect(facts.bash).toBe(`${BIN}/bash`)
    expect(facts.rg).toBe(`${LIBS}/libdsh_rg.so`)
  })

  it('reports missing tools instead of inventing paths', () => {
    const facts = detectRuntimeFacts(io({ DSH_NATIVE_LIB_DIR: LIBS }, []))
    expect(facts.bash).toBeUndefined()
    expect(verifyToolchain(facts).missing).toEqual(['bash', 'rg', 'busybox', 'landlock-run'])
    expect(verifyToolchain(facts).present).toEqual([])
  })
})

describe('composeShellPath', () => {
  it('puts shims before the runtime bin and system dirs', () => {
    const facts = detectRuntimeFacts(io({ DSH_SHELL_SHIMS_DIR: '/files/shims', DSH_NATIVE_LIB_DIR: LIBS }, []))
    expect(composeShellPath({ ...facts, runtimeBin: BIN })).toBe(`/files/shims:${BIN}:/system/bin:/system/xbin`)
  })

  it('omits missing directories', () => {
    const facts = detectRuntimeFacts(io({}, []))
    expect(composeShellPath(facts)).toBe('/system/bin:/system/xbin')
  })
})

describe('isExecDenial', () => {
  it('recognises SELinux and shell-level exec failures', () => {
    expect(isExecDenial('bash: /files/runtime-env/bin/rg: Permission denied')).toBe(true)
    expect(isExecDenial('[exit code: 126]')).toBe(true)
    expect(isExecDenial('ERROR: cannot execute /data/app/lib/arm64/libdsh_rg.so')).toBe(true)
  })

  it('does not treat ordinary command failure as an exec denial', () => {
    expect(isExecDenial('[exit code: 1]')).toBe(false)
    expect(isExecDenial('')).toBe(false)
    expect(isExecDenial('rg: no matches found')).toBe(false)
  })
})

describe('defaultShimsDir', () => {
  it('is app-private and validates its input', () => {
    expect(defaultShimsDir('/data/user/0/dev.dsh/files')).toBe('/data/user/0/dev.dsh/files/runtime/shims')
    expect(() => defaultShimsDir('files')).toThrowError(/absolute/)
  })
})
