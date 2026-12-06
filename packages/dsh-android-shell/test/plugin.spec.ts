import { describe, expect, it } from 'vitest'

import { apply, inject, installShellEnvironment, name, registerShell, type ShellPluginContext } from '../src/index.js'
import type { BashEnvFs } from '../src/bashenv.js'
import type { ShimFs } from '../src/shims.js'

const ROOT = '/data/user/0/dev.dsh/files'
const LIBS = '/data/app/lib/arm64'
const BIN = `${ROOT}/runtime-env/bin`
const SHIMS = `${ROOT}/runtime/shims`

class FakeShimFs implements ShimFs {
  readonly links = new Map<string, string>()
  mkdir(): void {}
  lstat(link: string): { isSymbolicLink(): boolean } | undefined {
    return this.links.has(link) ? { isSymbolicLink: () => true } : undefined
  }
  readlink(link: string): string {
    return this.links.get(link) ?? ''
  }
  symlink(target: string, link: string): void {
    this.links.set(link, target)
  }
  unlink(link: string): void {
    this.links.delete(link)
  }
}

function env(): NodeJS.ProcessEnv {
  return { DSH_NATIVE_LIB_DIR: LIBS, HOME: `${ROOT}/dsh-home`, DSH_HOME: `${ROOT}/dsh-home`, TMPDIR: `${ROOT}/tmp`, PATH: `${BIN}:/system/bin:/system/xbin` }
}

function fixtures(): { files: string[]; shimFs: FakeShimFs; bashEnvFs: BashEnvFs; writes: Array<[string, string]>; setEnv: Map<string, string> } {
  const writes: Array<[string, string]> = []
  return {
    files: [`${BIN}/bash`, `${BIN}/rg`, `${BIN}/busybox`, `${BIN}/landlock-run`],
    shimFs: new FakeShimFs(),
    bashEnvFs: { writeFile: (file, contents) => writes.push([file, contents]), chmod: () => undefined },
    writes,
    setEnv: new Map(),
  }
}

describe('plugin metadata', () => {
  it('mounts with no injected services so it works even when sandbox rows are replaced', () => {
    expect(name).toBe('android-shell')
    expect(inject).toEqual([])
  })
})

describe('installShellEnvironment', () => {
  it('derives appDataRoot from DSH_HOME, installs shims and writes BASH_ENV', () => {
    const f = fixtures()
    const environment = installShellEnvironment(
      {},
      {
        env: env(),
        io: { env: env(), exists: (candidate) => f.files.includes(candidate) },
        shimFs: f.shimFs,
        bashEnvFs: f.bashEnvFs,
        setEnv: (key, value) => void f.setEnv.set(key, value),
      },
    )
    expect(environment.facts.runtimeBin).toBe(BIN)
    expect(environment.facts.nativeLibDir).toBe(LIBS)
    expect(environment.path).toBe(`${SHIMS}:${BIN}:/system/bin:/system/xbin`)
    expect(environment.toolchain.missing).toEqual([])
    expect(environment.shims?.created).toContain(`${SHIMS}/bash`)
    expect(environment.shims?.created).toContain(`${SHIMS}/tar`)
    expect(environment.bashEnv?.file).toBe(`${ROOT}/runtime/bash_env.sh`)
    expect(environment.bashEnv?.script).toContain(`export PATH='${SHIMS}:${BIN}:/system/bin:/system/xbin':"\${PATH:-}"`)
    expect(environment.bashEnv?.script).toContain('unset DSH_ANDROID_SESSION')
    expect(f.setEnv.get('BASH_ENV')).toBe(`${ROOT}/runtime/bash_env.sh`)
  })

  it('honours config overrides and skips shim installation when disabled', () => {
    const f = fixtures()
    const environment = installShellEnvironment(
      { appDataRoot: '/custom/files', shimsDir: '/custom/shims', nativeLibDir: LIBS, installShims: false, bashEnvFallbackTools: [], exportBashEnv: false },
      {
        env: env(),
        io: { env: env(), exists: (candidate) => f.files.includes(candidate) },
        shimFs: f.shimFs,
        bashEnvFs: f.bashEnvFs,
        setEnv: (key, value) => void f.setEnv.set(key, value),
      },
    )
    expect(environment.shims).toBeUndefined()
    expect(environment.bashEnv?.file).toBe('/custom/files/runtime/bash_env.sh')
    expect(f.shimFs.links.size).toBe(0)
    expect(f.setEnv.size).toBe(0)
  })

  it('fails closed without an app data root or a native library dir', () => {
    expect(() => installShellEnvironment({}, { env: {}, io: { env: {}, exists: () => false } })).toThrowError(/appDataRoot/)
    const noLib = { ...env() }
    delete noLib['DSH_NATIVE_LIB_DIR']
    expect(() =>
      installShellEnvironment(
        { appDataRoot: ROOT },
        { env: noLib, io: { env: noLib, exists: () => false }, shimFs: new FakeShimFs(), bashEnvFs: { writeFile: () => undefined, chmod: () => undefined } },
      ),
    ).toThrowError(/DSH_NATIVE_LIB_DIR/)
  })

  it('warns instead of overwriting an inherited BASH_ENV', () => {
    const f = fixtures()
    const warnings: string[] = []
    const environment = installShellEnvironment(
      { appDataRoot: ROOT, nativeLibDir: LIBS },
      {
        env: { ...env(), BASH_ENV: '/existing/env.sh' },
        io: { env: env(), exists: (candidate) => f.files.includes(candidate) },
        shimFs: f.shimFs,
        bashEnvFs: f.bashEnvFs,
        setEnv: (key, value) => void f.setEnv.set(key, value),
        logger: { warn: (message) => warnings.push(message) },
      },
    )
    expect(environment.bashEnv?.file).toBe(`${ROOT}/runtime/bash_env.sh`)
    expect(f.setEnv.size).toBe(0)
    expect(warnings[0]).toContain('keeping inherited BASH_ENV=/existing/env.sh')
  })
})

describe('apply', () => {
  it('registers the android-shell service and logs the PATH summary', () => {
    const f = fixtures()
    const provided = new Map<string, unknown>()
    const ctx: ShellPluginContext & { provided: Map<string, unknown> } = {
      provided,
      provide: (serviceName, value) => provided.set(serviceName, value),
    }
    const logs: string[] = []
    apply(ctx, { appDataRoot: ROOT, nativeLibDir: LIBS }, {
      env: env(),
      io: { env: env(), exists: (candidate) => f.files.includes(candidate) },
      shimFs: f.shimFs,
      bashEnvFs: f.bashEnvFs,
      setEnv: () => undefined,
      logger: { info: (message) => logs.push(message) },
    })
    expect(provided.get('android-shell')).toMatchObject({ path: `${SHIMS}:${BIN}:/system/bin:/system/xbin` })
    expect(logs.some((line) => line.includes('missing=none'))).toBe(true)
  })

  it('throws when the context has no registration seam', () => {
    const f = fixtures()
    expect(() =>
      registerShell(
        {},
        {
          facts: { systemDirs: ['/system/bin'] },
          path: '/system/bin',
          toolchain: { present: [], missing: [] },
        },
      ),
    ).toThrowError(/ctx.provide/)
  })
})
