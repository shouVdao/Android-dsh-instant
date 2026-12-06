import { describe, expect, it } from 'vitest'

import { generateBashEnv, shellQuote, writeBashEnv, type BashEnvFs } from '../src/bashenv.js'

describe('shellQuote', () => {
  it('quotes spaces and embedded single quotes safely', () => {
    expect(shellQuote('/data/x')).toBe("'/data/x'")
    expect(shellQuote("it's")).toBe("'it'\\''s'")
  })

  it('rejects NUL bytes and non-strings', () => {
    expect(() => shellQuote('a\0b')).toThrowError(TypeError)
    expect(() => shellQuote(42 as unknown as string)).toThrowError(TypeError)
  })
})

describe('generateBashEnv', () => {
  it('prepends the composed PATH while preserving the inherited one', () => {
    const script = generateBashEnv({ path: '/shims:/runtime/bin:/system/bin' })
    expect(script).toContain(`export PATH='/shims:/runtime/bin:/system/bin':"\${PATH:-}"`)
    expect(script).toContain('generated BASH_ENV fallback')
  })

  it('exports HOME/TMPDIR/TMP and unsets the session token', () => {
    const script = generateBashEnv({ homeDir: '/files/dsh-home', tempDir: '/files/tmp', unsetNames: ['DSH_ANDROID_SESSION'] })
    expect(script).toContain("export HOME='/files/dsh-home'")
    expect(script).toContain("export TMPDIR='/files/tmp'")
    expect(script).toContain("export TMP='/files/tmp'")
    expect(script).toContain('unset DSH_ANDROID_SESSION')
  })

  it('emits absolute-path functions only when PATH lookup fails', () => {
    const script = generateBashEnv({ nativeLibDir: '/data/app/lib/arm64', fallbackTools: ['rg'] })
    expect(script).toContain("if [ -x '/data/app/lib/arm64/libdsh_rg.so' ] && ! command -v rg >/dev/null 2>&1; then")
    expect(script).toContain(`rg() { '/data/app/lib/arm64/libdsh_rg.so' "$@"; }`)
  })

  it('validates inputs instead of emitting a broken script', () => {
    expect(() => generateBashEnv({ path: 'relative' })).toThrowError(/absolute/)
    expect(() => generateBashEnv({ nativeLibDir: 'libs', fallbackTools: ['rg'] })).toThrowError(/absolute/)
    expect(() => generateBashEnv({ fallbackTools: ['../rg'] })).toThrowError(TypeError)
    expect(() => generateBashEnv({ unsetNames: ['not-a-name'] })).toThrowError(TypeError)
  })
})

describe('writeBashEnv', () => {
  it('writes the file with mode 0600', () => {
    const calls: Array<{ file: string; contents: string }> = []
    const modes: number[] = []
    const fs: BashEnvFs = {
      writeFile: (file, contents) => calls.push({ file, contents }),
      chmod: (_file, mode) => modes.push(mode),
    }
    const script = writeBashEnv('/files/runtime/bash_env.sh', { path: '/bin' }, fs)
    expect(calls).toEqual([{ file: '/files/runtime/bash_env.sh', contents: script }])
    expect(modes).toEqual([0o600])
  })

  it('rejects relative destinations', () => {
    const fs: BashEnvFs = { writeFile: () => undefined, chmod: () => undefined }
    expect(() => writeBashEnv('bash_env.sh', {}, fs)).toThrowError(/absolute/)
  })
})
