import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

import { AndroidSandboxProvider } from '../src/provider.js'
import { SandboxConfigError, SandboxUnavailableError } from '../src/contract.js'
import { apply, inject, name, registerSandbox, type SandboxPluginContext } from '../src/index.js'

function roots(): { root: string; dshHome: string; workspaces: string; workspace: string; temp: string } {
  const root = mkdtempSync(path.join(tmpdir(), 'dsh-sandbox-plugin-'))
  const dshHome = path.join(root, 'dsh-home')
  const workspaces = path.join(root, 'workspaces')
  const workspace = path.join(workspaces, 'agent-1')
  const temp = path.join(root, 'tmp')
  mkdirSync(dshHome, { recursive: true })
  mkdirSync(workspace, { recursive: true })
  return { root, dshHome, workspaces, workspace, temp }
}

function fakeContext(): SandboxPluginContext & { provided: Map<string, unknown> } {
  const provided = new Map<string, unknown>()
  return {
    provided,
    provide(serviceName: string, value: unknown) {
      provided.set(serviceName, value)
      return () => provided.delete(serviceName)
    },
  }
}

const okSpawn = () => ({ status: 0 as const, stdout: 'landlock: fully enforced' })

describe('plugin metadata', () => {
  it('registers as sandbox-android with no injected services', () => {
    expect(name).toBe('sandbox-android')
    expect(inject).toEqual([])
  })
})

describe('apply', () => {
  it('registers a live provider as the sandbox service', () => {
    const f = roots()
    const ctx = fakeContext()
    apply(
      ctx,
      { appDataRoot: f.root, dshHome: f.dshHome, workspacesRoot: f.workspaces, tempRoot: f.temp },
      { spawn: okSpawn, env: {} },
    )
    const provider = ctx.provided.get('sandbox')
    expect(provider).toBeInstanceOf(AndroidSandboxProvider)
    expect(typeof (provider as AndroidSandboxProvider).confine).toBe('function')
  })

  it('derives workspaces/temp/lazily from DSH_HOME when config is minimal', () => {
    const f = roots()
    const ctx = fakeContext()
    apply(ctx, {}, { spawn: okSpawn, env: { DSH_HOME: f.dshHome } })
    const provider = ctx.provided.get('sandbox') as AndroidSandboxProvider
    expect(provider.config.workspacesRoot).toBe(path.join(f.root, 'workspaces'))
    expect(provider.config.tempRoot).toBe(path.join(f.root, 'tmp'))
    expect(provider.config.launcherPath).toBe('landlock-run')
  })

  it('falls back to ctx.set when ctx.provide is unavailable', () => {
    const f = roots()
    const assigned = new Map<string, unknown>()
    registerSandbox(
      {
        set(serviceName: string, value: unknown) {
          assigned.set(serviceName, value)
          return () => assigned.delete(serviceName)
        },
      },
      new AndroidSandboxProvider(
        { appDataRoot: f.root, dshHome: f.dshHome, workspacesRoot: f.workspaces, tempRoot: f.temp },
        { spawn: okSpawn, env: {} },
      ),
    )
    expect(assigned.has('sandbox')).toBe(true)
  })

  it('throws a config error when the context exposes no registration seam', () => {
    const f = roots()
    expect(() =>
      registerSandbox(
        {},
        new AndroidSandboxProvider(
          { appDataRoot: f.root, dshHome: f.dshHome, workspacesRoot: f.workspaces, tempRoot: f.temp },
          { spawn: okSpawn, env: {} },
        ),
      ),
    ).toThrowError(SandboxConfigError)
  })

  it('rejects unknown fallback modes at start-up', () => {
    const f = roots()
    expect(() =>
      apply(fakeContext(), {
        appDataRoot: f.root,
        dshHome: f.dshHome,
        workspacesRoot: f.workspaces,
        tempRoot: f.temp,
        // @ts-expect-error deliberately invalid config must fail closed
        fallback: 'silent',
      }),
    ).toThrowError(expect.objectContaining({ code: 'SANDBOX_INVALID_CONFIG' }))
  })

  it('refuses to start without any app-data root (would be unconfined otherwise)', () => {
    expect(() => apply(fakeContext(), {}, { spawn: okSpawn, env: {} })).toThrowError(SandboxConfigError)
  })
})

describe('upstream error message shape', () => {
  it('keeps the message consumers match on', () => {
    const error = new SandboxUnavailableError('workspace-write', 'probe failed')
    expect(error.name).toBe('SandboxUnavailableError')
    expect(error.code).toBe('SANDBOX_UNAVAILABLE')
    expect(error.message.startsWith('sandbox mode "workspace-write" is requested but no sandbox backend is usable')).toBe(true)
    expect(error.message).toContain('Runner failure: probe failed')
  })
})
