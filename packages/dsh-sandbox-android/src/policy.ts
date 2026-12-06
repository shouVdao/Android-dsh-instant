/**
 * Tier selection: turn a Landlock probe result plus the configured tier-2
 * policy into an explicit decision. Kept pure so the truthfulness rules are
 * unit-testable without a device.
 */

import type { SandboxEnforcement } from './contract.js'
import type { ProbeResult } from './landlock.js'

/** What to do when the kernel cannot enforce Landlock (tier 2). */
export type FallbackMode = 'strict' | 'approval' | 'app-uid'

export const FALLBACK_MODES: readonly FallbackMode[] = ['strict', 'approval', 'app-uid']

/** `landlock` = kernel tier; `app-uid` = opt-in partial tier; strict/approval refuse. */
export type Tier = 'landlock' | 'strict' | 'approval' | 'app-uid'

export interface TierDecision {
  tier: Tier
  /**
   * Present for `landlock` and `app-uid` only. `full` is only ever produced by
   * a `full` probe; `app-uid` is always `partial`; refusal tiers never carry one.
   */
  enforcement?: SandboxEnforcement
  probe: ProbeResult
}

export function isFallbackMode(value: unknown): value is FallbackMode {
  return typeof value === 'string' && (FALLBACK_MODES as readonly string[]).includes(value)
}

/**
 * Decide what `confine()` must do.
 *
 * `partial` probe → Landlock is in use but with an older ABI, so the reported
 * enforcement is `partial` (never upgraded to `full`). `unusable` probe → the
 * provider either refuses (strict/approval; the caller throws
 * `SandboxUnavailableError`) or, when the operator explicitly opted in, runs
 * under the Android app-UID boundary and reports `enforcement: 'partial'`.
 */
export function decideTier(probe: ProbeResult, fallback: FallbackMode): TierDecision {
  if (probe.enforcement === 'full') {
    return { tier: 'landlock', enforcement: 'full', probe }
  }
  if (probe.enforcement === 'partial') {
    return { tier: 'landlock', enforcement: 'partial', probe }
  }
  switch (fallback) {
    case 'app-uid':
      return { tier: 'app-uid', enforcement: 'partial', probe }
    case 'approval':
      return { tier: 'approval', probe }
    case 'strict':
      return { tier: 'strict', probe }
  }
}

/** Human-readable, log-safe explanation of a decision (no argv, no env). */
export function describeDecision(decision: TierDecision, fallback: FallbackMode): string {
  const probe = `Landlock probe: ${decision.probe.enforcement} (${decision.probe.detail})`
  switch (decision.tier) {
    case 'landlock':
      return `${probe}; enforcing with Landlock at enforcement=${decision.enforcement}`
    case 'app-uid':
      return `${probe}; fallback "app-uid": App-UID boundary only — enforcement=partial (no kernel-level file sandboxing)`
    case 'approval':
      return `${probe}; fallback "approval": refusing to run unconfined and letting the consumer request danger-full-access approval`
    case 'strict':
      return `${probe}; fallback "strict": refusing to run unconfined (SANDBOX_UNAVAILABLE)`
  }
  // Unreachable, but keeps the fallback switch honest under noImplicitReturns.
  return `${probe}; fallback ${fallback}`
}
