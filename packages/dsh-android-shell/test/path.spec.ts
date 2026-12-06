import { describe, expect, it } from 'vitest'

import { ANDROID_SYSTEM_DIRS, composeAndroidPath, splitPath } from '../src/path.js'

describe('splitPath', () => {
  it('drops empty segments and tolerates undefined', () => {
    expect(splitPath('/a::/b:')).toEqual(['/a', '/b'])
    expect(splitPath(undefined)).toEqual([])
  })
})

describe('composeAndroidPath', () => {
  it('orders shims, runtime bin, extra, system dirs, inherited PATH', () => {
    expect(
      composeAndroidPath({
        shimsDir: '/data/user/0/app/files/runtime/shims',
        runtimeBin: '/data/user/0/app/files/runtime-env/bin',
        extra: ['/data/local/tmp/tools'],
        basePath: '/custom/bin:/system/bin',
      }),
    ).toBe(
      '/data/user/0/app/files/runtime/shims:/data/user/0/app/files/runtime-env/bin:/data/local/tmp/tools:/system/bin:/system/xbin:/custom/bin',
    )
  })

  it('dedupes first occurrence so /system/bin can never shadow bash', () => {
    const path = composeAndroidPath({ runtimeBin: '/system/bin', basePath: '/system/bin:/system/xbin', systemDirs: [] })
    expect(path).toBe('/system/bin:/system/xbin')
  })

  it('drops relative and Windows entries', () => {
    expect(composeAndroidPath({ extra: ['relative/bin', 'C:\\tools', '.', '/ok'], systemDirs: [] })).toBe('/ok')
  })

  it('normalises trailing slashes but keeps the root', () => {
    expect(composeAndroidPath({ extra: ['/data/x/', '/'], systemDirs: [] })).toBe('/data/x:/')
  })

  it('uses the Android system dirs by default', () => {
    expect(composeAndroidPath({ runtimeBin: '/r/bin' }).split(':')).toEqual(['/r/bin', ...ANDROID_SYSTEM_DIRS])
  })

  it('returns an empty string when nothing is valid', () => {
    expect(composeAndroidPath({ systemDirs: [], extra: ['nope'] })).toBe('')
  })
})
