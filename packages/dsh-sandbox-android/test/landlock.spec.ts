import { describe, expect, it } from 'vitest'

import {
  assertPositiveTimeout,
  grantArgs,
  landlockGrantArgv,
  LANDLOCK_DENIAL_SIGNATURES,
  LANDLOCK_RUNNER_RULES,
  probeLandlock,
  sanitizedProbeEnv,
  wrapWithLandlock,
  type ProbeSpawn,
  type ProbeSpawnResult,
} from '../src/landlock.js'

function fakeSpawn(result: ProbeSpawnResult): ProbeSpawn {
  return () => ({ ...result })
}

describe('probeLandlock', () => {
  it('reports full only for the launcher full-enforcement line', () => {
    const probe = probeLandlock({
      launcherPath: 'landlock-run',
      spawn: fakeSpawn({ status: 0, stdout: 'landlock: fully enforced\n' }),
    })
    expect(probe.enforcement).toBe('full')
    expect(probe.detail).toBe('landlock: fully enforced')
  })

  it('reports partial for the older-ABI line', () => {
    const probe = probeLandlock({
      launcherPath: '/lib/libdsh_landlock_run.so',
      spawn: fakeSpawn({ status: 0, stdout: 'landlock: partially enforced (older ABI)\n' }),
    })
    expect(probe.enforcement).toBe('partial')
  })

  it('treats launcher exit 125 as unusable and keeps the diagnostic', () => {
    const stderr = 'landlock-run: landlock is not enforced by this kernel (ABI unsupported or disabled)\n'
    const probe = probeLandlock({ launcherPath: 'landlock-run', spawn: fakeSpawn({ status: 125, stderr }) })
    expect(probe.enforcement).toBe('unusable')
    expect(probe.detail).toContain('exited with code 125')
    expect(probe.detail).toContain('landlock is not enforced')
  })

  it('treats a timeout/signal kill as unusable', () => {
    const probe = probeLandlock({
      launcherPath: 'landlock-run',
      timeoutMs: 250,
      spawn: fakeSpawn({ status: null, signal: 'SIGTERM' }),
    })
    expect(probe.enforcement).toBe('unusable')
    expect(probe.detail).toContain('did not exit within 250ms')
  })

  it('treats a missing launcher as unusable (never optimistic)', () => {
    const probe = probeLandlock({
      launcherPath: 'landlock-run',
      spawn: () => ({ status: null, error: new Error('spawnSync landlock-run ENOENT') }),
    })
    expect(probe.enforcement).toBe('unusable')
    expect(probe.detail).toContain('cannot start')
  })

  it('treats success with unrecognised output as unusable', () => {
    const probe = probeLandlock({ launcherPath: 'landlock-run', spawn: fakeSpawn({ status: 0, stdout: 'ok\n' }) })
    expect(probe.enforcement).toBe('unusable')
    expect(probe.detail).toContain('unrecognised output')
  })

  it('runs exactly the contract probe and passes a sanitized environment', () => {
    let seenFile = ''
    let seenArgs: readonly string[] = []
    let seenEnv: NodeJS.ProcessEnv = {}
    const spawn: ProbeSpawn = (file, args, options) => {
      seenFile = file
      seenArgs = args
      seenEnv = options.env
      return { status: 0, stdout: 'landlock: fully enforced' }
    }
    probeLandlock({
      launcherPath: '/data/app/lib/libdsh_landlock_run.so',
      timeoutMs: 1234,
      env: {
        PATH: '/system/bin',
        LD_LIBRARY_PATH: '/lib',
        DEEPSEEK_API_KEY: 'sk-live-secret',
        DSH_ANDROID_SESSION: 'session-token',
        DSH_HOME: '/data/user/0/app/files/dsh-home',
        TOKEN: 'tok',
      },
      spawn,
    })
    expect(seenFile).toBe('/data/app/lib/libdsh_landlock_run.so')
    expect([...seenArgs]).toEqual(['--probe'])
    expect(seenEnv['PATH']).toBe('/system/bin')
    expect(seenEnv['LD_LIBRARY_PATH']).toBe('/lib')
    expect(seenEnv['DEEPSEEK_API_KEY']).toBeUndefined()
    expect(seenEnv['DSH_ANDROID_SESSION']).toBeUndefined()
    expect(seenEnv['DSH_HOME']).toBeUndefined()
    expect(seenEnv['TOKEN']).toBeUndefined()
  })

  it('rejects zero/negative/NaN timeouts (spawnSync treats 0 as unbounded)', () => {
    for (const timeout of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => assertPositiveTimeout(timeout)).toThrow(RangeError)
    }
  })
})

describe('sanitizedProbeEnv', () => {
  it('drops credential-shaped and DSH_* names but keeps runtime paths', () => {
    const sanitized = sanitizedProbeEnv({
      PATH: '/system/bin',
      HOME: '/data/user/0/app/files/dsh-home',
      DSH_NATIVE_LIB_DIR: '/data/app/lib',
      GITHUB_TOKEN: 'ghp_x',
      MY_PASSWORD: 'p',
      API_SECRET: 's',
      LANG: 'C.UTF-8',
    })
    expect(Object.keys(sanitized).sort()).toEqual(['HOME', 'LANG', 'PATH'])
  })
})

describe('grant construction', () => {
  it('emits --ro entries before --rw entries', () => {
    expect(grantArgs(['/'], ['/dev/null', '/tmp'])).toEqual(['--ro', '/', '--rw', '/dev/null', '--rw', '/tmp'])
  })

  it('read-only grants the world read-only and only /dev/null writable', () => {
    const argv = landlockGrantArgv({ mode: 'read-only' }, { workspaceRoot: '/data/ws', tempRoot: '/data/tmp' })
    expect(argv).toEqual(['--ro', '/', '--rw', '/dev/null'])
    expect(argv.join(' ')).not.toContain('/data/ws')
  })

  it('workspace-write grants the private temp root, workspace and extra roots — not /tmp', () => {
    const argv = landlockGrantArgv(
      { mode: 'workspace-write' },
      { workspaceRoot: '/data/ws', tempRoot: '/data/tmp', additionalWritableRoots: ['/data/extra'] },
    )
    expect(argv).toEqual(['--ro', '/', '--rw', '/dev/null', '--rw', '/data/tmp', '--rw', '/data/ws', '--rw', '/data/extra'])
    // Android has no /tmp; upstream's hard-coded grant is replaced by config.
    expect(argv).not.toContain('/tmp')
  })

  it('wraps with launcher, grants and the mandatory -- separator', () => {
    const argv = wrapWithLandlock(
      ['bash', '-c', 'echo hi'],
      { mode: 'workspace-write' },
      { workspaceRoot: '/data/ws', tempRoot: '/data/tmp' },
      '/data/lib/libdsh_landlock_run.so',
    )
    expect(argv).toEqual([
      '/data/lib/libdsh_landlock_run.so',
      '--ro',
      '/',
      '--rw',
      '/dev/null',
      '--rw',
      '/data/tmp',
      '--rw',
      '/data/ws',
      '--',
      'bash',
      '-c',
      'echo hi',
    ])
  })
})

describe('contract constants', () => {
  it('mirrors upstream denial signature and runner-failure rule', () => {
    expect(LANDLOCK_DENIAL_SIGNATURES).toEqual(['permission denied'])
    expect(LANDLOCK_RUNNER_RULES).toEqual([
      {
        allowedExitCodes: [125],
        fatalSignatures: ['landlock-run: '],
        informationalLines: ['landlock-run: partial enforcement (older Landlock ABI)'],
      },
    ])
  })
})
