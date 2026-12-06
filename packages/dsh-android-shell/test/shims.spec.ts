import { describe, expect, it } from 'vitest'

import { ensureShimLinks, KNOWN_BUSYBOX_APPLETS, planShimLinks, SHIM_SOURCES, type ShimFs } from '../src/shims.js'

const SHIMS = '/files/runtime/shims'
const LIBS = '/data/app/lib/arm64'

class FakeFs implements ShimFs {
  readonly links = new Map<string, string>()
  readonly files = new Set<string>()
  readonly dirs = new Set<string>()
  mkdir(directory: string): void {
    this.dirs.add(directory)
  }
  lstat(link: string): { isSymbolicLink(): boolean } | undefined {
    if (this.links.has(link)) return { isSymbolicLink: () => true }
    if (this.files.has(link)) return { isSymbolicLink: () => false }
    return undefined
  }
  readlink(link: string): string {
    const target = this.links.get(link)
    if (target === undefined) throw new Error('ENOENT')
    return target
  }
  symlink(target: string, link: string): void {
    if (this.links.has(link) || this.files.has(link)) throw new Error('EEXIST')
    this.links.set(link, target)
  }
  unlink(link: string): void {
    if (!this.links.delete(link)) this.files.delete(link)
  }
}

describe('planShimLinks', () => {
  it('links the runtime binaries first and busybox applets after them', () => {
    const plan = planShimLinks({ shimsDir: SHIMS, nativeLibDir: LIBS })
    const names = plan.map((entry) => entry.name)
    expect(names.slice(0, 4)).toEqual(['bash', 'rg', 'busybox', 'landlock-run'])
    expect(names).toContain('sh')
    expect(names).toContain('tar')
    expect(names).toContain('ps')
    expect(new Set(names).size).toBe(names.length)
    expect(plan.find((entry) => entry.name === 'bash')?.target).toBe(`${LIBS}/${SHIM_SOURCES.bash}`)
    expect(plan.find((entry) => entry.name === 'tar')?.target).toBe(`${LIBS}/${SHIM_SOURCES.busybox}`)
  })

  it('never lets a busybox applet shadow a real binary', () => {
    const plan = planShimLinks({ shimsDir: SHIMS, nativeLibDir: LIBS, applets: ['sh', 'busybox', 'bash', 'rg', 'tar'] })
    expect(plan.map((entry) => entry.name)).toEqual(['bash', 'rg', 'busybox', 'landlock-run', 'sh', 'tar'])
  })

  it('rejects invalid applet names and relative directories', () => {
    expect(() => planShimLinks({ shimsDir: SHIMS, nativeLibDir: LIBS, applets: ['../escape'] })).toThrowError(TypeError)
    expect(() => planShimLinks({ shimsDir: 'relative/shims', nativeLibDir: LIBS })).toThrowError(/absolute/)
    expect(() => planShimLinks({ shimsDir: SHIMS, nativeLibDir: 'libs' })).toThrowError(/absolute/)
  })

  it('keeps the known applet list aligned with the Kotlin publisher', () => {
    expect(KNOWN_BUSYBOX_APPLETS).toContain('find')
    expect(KNOWN_BUSYBOX_APPLETS).toContain('awk')
    expect(KNOWN_BUSYBOX_APPLETS).not.toContain('bash')
  })
})

describe('ensureShimLinks', () => {
  it('creates every link once, then reports them as kept', () => {
    const fs = new FakeFs()
    const plan = planShimLinks({ shimsDir: SHIMS, nativeLibDir: LIBS, applets: ['sh', 'tar'] })
    const first = ensureShimLinks(plan, fs)
    expect(first.created).toHaveLength(plan.length)
    expect(first.replaced).toHaveLength(0)
    expect(fs.dirs.has(SHIMS)).toBe(true)
    const second = ensureShimLinks(plan, fs)
    expect(second.kept).toHaveLength(plan.length)
    expect(second.created).toHaveLength(0)
  })

  it('replaces a link that points at the wrong library and a foreign regular file', () => {
    const fs = new FakeFs()
    const plan = planShimLinks({ shimsDir: SHIMS, nativeLibDir: LIBS, applets: [] })
    fs.links.set(`${SHIMS}/bash`, '/old/libdsh_bash.so')
    fs.files.add(`${SHIMS}/rg`)
    const result = ensureShimLinks(plan, fs)
    expect(result.replaced).toEqual([`${SHIMS}/bash`, `${SHIMS}/rg`])
    expect(fs.links.get(`${SHIMS}/bash`)).toBe(`${LIBS}/${SHIM_SOURCES.bash}`)
    expect(fs.links.get(`${SHIMS}/rg`)).toBe(`${LIBS}/${SHIM_SOURCES.rg}`)
  })
})
