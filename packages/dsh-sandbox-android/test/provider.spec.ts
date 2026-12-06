import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

import {
  SandboxInvalidRootError,
  SandboxModeError,
  SandboxUnavailableError,
  SANDBOX_INVALID_MODE,
  SANDBOX_INVALID_ROOT,
  SANDBOX_UNAVAILABLE,
  type SandboxPolicy,
  type SandboxProviderLike,
} from '../src/contract.js'
import type { ProbeResult } from '../src/landlock.js'
import type { ProbeSpawn, ProbeSpawnResult } from '../src/landlock.js'
import type { AndroidSandboxConfig } from '../src/config.js'
import { AndroidSandboxProvider } from '../src/provider.js'
import { canonicalPath } from '../src/workspace.js'

interface Fixture {
  root: string
  dshHome: string
  workspaces: string
  workspace: string
  temp: string
}

function fixture(): Fixture {
  const root = mkdtempSync(path.join(tmpdir(), 'dsh-sandbox-provider-'))
  const dshHome = path.join(root, 'dsh-home')
  const workspaces = path.join(root, 'workspaces')
  const workspace = path.join(workspaces, 'agent-1')
  const temp = path.join(root, 'tmp')
  mkdirSync(dshHome, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  return { root, dshHome, workspaces, workspace, temp }
}

function spawnReturning(result: ProbeSpawnResult, counter?: { calls: number }): ProbeSpawn {
  return () => {
    if (counter) counter.calls += 1
    return { ...result }
  }
}

const fullProbe: ProbeSpawnResult = { status: 0, stdout: 'landlock: fully enforced\n' }
const unusableProbe: ProbeSpawnResult = {
  status: 125,
  stderr: 'landlock-run: landlock is not enforced by this kernel (ABI unsupported or disabled)\n',
}

function makeProvider(f: Fixture, spawn: ProbeSpawn, config: Partial<AndroidSandboxConfig> = {}): AndroidSandboxProvider {
  return new AndroidSandboxProvider(
    {
      appDataRoot: f.root,
      dshHome: f.dshHome,
      workspacesRoot: f.workspaces,
      tempRoot: f.temp,
      launcherPath: 'landlock-run',
      probeTimeoutMs: 500,
      probeTtlMs: 60_000,
      ...config,
    },
    { spawn, env: {} },
  )
}

function policy(mode: SandboxPolicy['mode'], workspaceRoot: string, extra: Partial<SandboxPolicy> = {}): SandboxPolicy {
  return { mode, workspaceRoot, ...extra }
}

describe('workspace boundary at runtime', () => {
  it('rejects dsh-home as the workspace root before probing', async () => {
    const f = fixture()
    const counter = { calls: 0 }
    const provider = makeProvider(f, spawnReturning(fullProbe, counter))
    await expect(provider.confine(['bash', '-c', 'env'], policy('read-only', f.dshHome))).rejects.toMatchObject({
      name: 'SandboxInvalidRootError',
      code: SANDBOX_INVALID_ROOT,
    })
    expect(counter.calls).toBe(0)
  })

  it('rejects a workspace outside the configured workspaces root', async () => {
    const f = fixture()
    const provider = makeProvider(f, spawnReturning(fullProbe))
    const outside = path.join(f.root, 'outside')
    mkdirSync(outside)
    await expect(provider.confine(['bash', '-c', 'true'], policy('read-only', outside))).rejects.toBeInstanceOf(
      SandboxInvalidRootError,
    )
  })

  it('rejects an additional writable root that exposes dsh-home', async () => {
    const f = fixture()
    const provider = makeProvider(f, spawnReturning(fullProbe))
    await expect(
      provider.confine(
        ['bash', '-c', 'true'],
        policy('workspace-write', f.workspace, { additionalWritableRoots: [f.dshHome] }),
      ),
    ).rejects.toMatchObject({ code: SANDBOX_INVALID_ROOT })
  })

  it('rejects danger-full-access instead of passing it through', async () => {
    const f = fixture()
    const provider = makeProvider(f, spawnReturning(fullProbe))
    const escaped = policy('read-only', f.workspace) as unknown as SandboxPolicy
    ;(escaped as { mode: string }).mode = 'danger-full-access'
    await expect(provider.confine(['bash', '-c', 'true'], escaped)).rejects.toMatchObject({
      name: 'SandboxModeError',
      code: SANDBOX_INVALID_MODE,
    })
    await expect(provider.confine(['bash', '-c', 'true'], escaped)).rejects.toBeInstanceOf(SandboxModeError)
  })
})

describe('Landlock tier (probe full/partial)', () => {
  it('wraps read-only commands with --ro / and only /dev/null writable', async () => {
    const f = fixture()
    const provider = makeProvider(f, spawnReturning(fullProbe))
    const result = await provider.confine(['bash', '-c', 'cat /etc/hosts'], policy('read-only', f.workspace))
    const expectedRoots = ['--ro', '/', '--rw', '/dev/null']
    expect(result.enforcement).toBe('full')
    expect(result.argv.slice(0, 5)).toEqual(['landlock-run', ...expectedRoots])
    expect(result.argv[5]).toBe('--')
    expect(result.argv.slice(6)).toEqual(['bash', '-c', 'cat /etc/hosts'])
    expect(result.denialSignatures).toEqual(['permission denied'])
    expect(result.runnerFailureRules).toHaveLength(1)
  })

  it('workspace-write grants the workspace and the private temp root', async () => {
    const f = fixture()
    const provider = makeProvider(f, spawnReturning(fullProbe))
    const result = await provider.confine(['bash', '-c', 'touch a'], policy('workspace-write', f.workspace))
    const argv = result.argv
    const rwValues = argv.filter((_, index) => argv[index - 1] === '--rw')
    expect(rwValues).toContain('/dev/null')
    expect(rwValues).toContain(canonicalPath(f.temp))
    expect(rwValues).toContain(canonicalPath(f.workspace))
    expect(rwValues).not.toContain('/tmp')
  })

  it('includes validated additional writable roots', async () => {
    const f = fixture()
    const extra = path.join(f.root, 'extra')
    mkdirSync(extra)
    const provider = makeProvider(f, spawnReturning(fullProbe))
    const result = await provider.confine(
      ['bash', '-c', 'true'],
      policy('workspace-write', f.workspace, { additionalWritableRoots: [extra] }),
    )
    const rwValues = result.argv.filter((_, index) => result.argv[index - 1] === '--rw')
    expect(rwValues).toContain(canonicalPath(extra))
  })

  it('reports partial enforcement (never full) on an older-ABI probe', async () => {
    const f = fixture()
    const provider = makeProvider(f, spawnReturning({ status: 0, stdout: 'landlock: partially enforced (older ABI)' }))
    const result = await provider.confine(['bash', '-c', 'true'], policy('read-only', f.workspace))
    expect(result.enforcement).toBe('partial')
    expect(provider.report()).toMatchObject({ tier: 'landlock', enforcement: 'partial' })
  })
})

describe('tier 2: no Landlock', () => {
  it('strict mode refuses with SANDBOX_UNAVAILABLE and never returns argv', async () => {
    const f = fixture()
    const provider = makeProvider(f, spawnReturning(unusableProbe), { fallback: 'strict' })
    const error = await provider.confine(['bash', '-c', 'id'], policy('read-only', f.workspace)).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(SandboxUnavailableError)
    expect(error).toMatchObject({ name: 'SandboxUnavailableError', code: SANDBOX_UNAVAILABLE, mode: 'read-only' })
    expect((error as Error).message).toContain('refusing to run the command unconfined')
    expect((error as Error).message).toContain('fallback="strict"')
    expect((error as Error).message).toContain('Runner failure:')
  })

  it('approval mode refuses with an explicit justification path', async () => {
    const f = fixture()
    const provider = makeProvider(f, spawnReturning(unusableProbe), { fallback: 'approval' })
    const error = await provider.confine(['bash', '-c', 'id'], policy('workspace-write', f.workspace)).catch((caught: unknown) => caught)
    expect(error).toMatchObject({ code: SANDBOX_UNAVAILABLE })
    expect((error as Error).message).toContain('danger-full-access with an explicit justification')
  })

  it('app-uid opt-in returns the bare argv with enforcement partial and no denial markers', async () => {
    const f = fixture()
    const provider = makeProvider(f, spawnReturning(unusableProbe), { fallback: 'app-uid' })
    const result = await provider.confine(['bash', '-c', 'id'], policy('workspace-write', f.workspace))
    expect(result.argv).toEqual(['bash', '-c', 'id'])
    expect(result.enforcement).toBe('partial')
    expect(result.denialSignatures).toEqual([])
    expect(result.runnerFailureRules).toEqual([])
    expect(provider.report()).toMatchObject({ tier: 'app-uid', enforcement: 'partial' })
  })

  it('reports the honest tier even before the first confine', async () => {
    const f = fixture()
    const provider = makeProvider(f, spawnReturning(unusableProbe))
    expect(provider.report().tier).toBe('unprobed')
    const probe = await provider.probe()
    expect(probe.enforcement).toBe('unusable')
    expect(provider.report().tier).toBe('strict')
  })
})

describe('cancellation, caching and diagnostics', () => {
  it('rejects an already-aborted signal without probing', async () => {
    const f = fixture()
    const counter = { calls: 0 }
    const provider = makeProvider(f, spawnReturning(fullProbe, counter))
    const controller = new AbortController()
    controller.abort()
    await expect(provider.confine(['bash', '-c', 'true'], policy('read-only', f.workspace), controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    })
    expect(counter.calls).toBe(0)
  })

  it('caches the probe for probeTtlMs and honours ttl=0', async () => {
    const f = fixture()
    const counter = { calls: 0 }
    const provider = makeProvider(f, spawnReturning(fullProbe, counter))
    await provider.confine(['bash', '-c', 'true'], policy('read-only', f.workspace))
    await provider.confine(['bash', '-c', 'true'], policy('read-only', f.workspace))
    expect(counter.calls).toBe(1)

    const uncached = makeProvider(f, spawnReturning(fullProbe, counter), { probeTtlMs: 0 })
    await uncached.confine(['bash', '-c', 'true'], policy('read-only', f.workspace))
    await uncached.confine(['bash', '-c', 'true'], policy('read-only', f.workspace))
    expect(counter.calls).toBe(3)
  })

  it('never leaks credential-shaped environment values into argv or probe env', async () => {
    const f = fixture()
    const secret = 'sk-live-DO-NOT-LEAK'
    let probeEnv: NodeJS.ProcessEnv = {}
    const spawn: ProbeSpawn = (_file, _args, options) => {
      probeEnv = options.env
      return { status: 0, stdout: 'landlock: fully enforced' }
    }
    const provider = new AndroidSandboxProvider(
      { appDataRoot: f.root, workspacesRoot: f.workspaces, tempRoot: f.temp, launcherPath: 'landlock-run' },
      {
        spawn,
        env: { PATH: '/system/bin', DEEPSEEK_API_KEY: secret, DSH_ANDROID_SESSION: secret, HOME: f.dshHome },
      },
    )
    const result = await provider.confine(['bash', '-c', 'echo "it works"'], policy('workspace-write', f.workspace))
    expect(probeEnv['DEEPSEEK_API_KEY']).toBeUndefined()
    expect(probeEnv['DSH_ANDROID_SESSION']).toBeUndefined()
    expect(JSON.stringify(result.argv)).not.toContain(secret)
    expect(JSON.stringify(provider.report())).not.toContain(secret)
  })

  it('exposes a structural SandboxProvider contract', () => {
    const f = fixture()
    const provider = makeProvider(f, spawnReturning(fullProbe))
    // Compile-time: our provider is assignable to the mirrored upstream shape.
    const contract: SandboxProviderLike = provider
    expect(typeof contract.confine).toBe('function')
    const enforced: ProbeResult['enforcement'] = 'partial'
    expect(['full', 'partial', 'unusable']).toContain(enforced)
  })
})
