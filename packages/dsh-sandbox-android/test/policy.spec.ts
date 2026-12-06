import { describe, expect, it } from 'vitest'

import { describeDecision, decideTier, isFallbackMode } from '../src/policy.js'
import type { ProbeResult } from '../src/landlock.js'

const full: ProbeResult = { enforcement: 'full', detail: 'landlock: fully enforced', launcherPath: 'landlock-run' }
const partial: ProbeResult = { enforcement: 'partial', detail: 'landlock: partially enforced (older ABI)', launcherPath: 'landlock-run' }
const unusable: ProbeResult = {
  enforcement: 'unusable',
  detail: 'probe exited with code 125: landlock-run: landlock is not enforced by this kernel',
  launcherPath: 'landlock-run',
}

describe('decideTier', () => {
  it('uses Landlock with full enforcement when the probe is full', () => {
    expect(decideTier(full, 'strict')).toMatchObject({ tier: 'landlock', enforcement: 'full' })
    expect(decideTier(full, 'app-uid')).toMatchObject({ tier: 'landlock', enforcement: 'full' })
  })

  it('reports partial (never full) when the launcher is on an older ABI', () => {
    const decision = decideTier(partial, 'strict')
    expect(decision.tier).toBe('landlock')
    expect(decision.enforcement).toBe('partial')
  })

  it('refuses in strict mode without Landlock', () => {
    const decision = decideTier(unusable, 'strict')
    expect(decision.tier).toBe('strict')
    expect(decision.enforcement).toBeUndefined()
  })

  it('refuses with approval guidance in approval mode without Landlock', () => {
    expect(decideTier(unusable, 'approval')).toMatchObject({ tier: 'approval' })
    expect(decideTier(unusable, 'approval').enforcement).toBeUndefined()
  })

  it('only the explicit app-uid opt-in downgrades, always as partial', () => {
    const decision = decideTier(unusable, 'app-uid')
    expect(decision).toMatchObject({ tier: 'app-uid', enforcement: 'partial' })
    expect(decision.enforcement).not.toBe('full')
  })

  it('never yields full for an unusable probe under any fallback', () => {
    for (const fallback of ['strict', 'approval', 'app-uid'] as const) {
      expect(decideTier(unusable, fallback).enforcement).not.toBe('full')
    }
  })
})

describe('describeDecision', () => {
  it('mentions the partial App-UID boundary instead of claiming a sandbox', () => {
    const text = describeDecision(decideTier(unusable, 'app-uid'), 'app-uid')
    expect(text).toContain('App-UID')
    expect(text).toContain('enforcement=partial')
    expect(text).toContain('no kernel-level file sandboxing')
  })

  it('explains the approval path when configured', () => {
    expect(describeDecision(decideTier(unusable, 'approval'), 'approval')).toContain('danger-full-access approval')
  })
})

describe('isFallbackMode', () => {
  it('accepts only the documented modes', () => {
    expect(['strict', 'approval', 'app-uid'].every(isFallbackMode)).toBe(true)
    expect(isFallbackMode('off')).toBe(false)
    expect(isFallbackMode(undefined)).toBe(false)
  })
})
