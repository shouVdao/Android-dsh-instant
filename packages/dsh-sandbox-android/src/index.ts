/**
 * Cordis plugin entry for `@dsh-instant/dsh-sandbox-android`.
 *
 * The bundle patch disables the upstream `sandbox` row (`dsh-sandbox-local`,
 * which has no `android` platform chain and would fail every confined command)
 * and inserts this plugin instead. Registration uses the cordis reflection
 * layer (`ctx.provide`), which is the public, fibre-scoped service API; the
 * host mounts out-of-tree plugins structurally, so no `@deepseek-ai/*` import
 * is possible or wanted here.
 */

import type { AndroidSandboxConfig } from './config.js'
import { SandboxConfigError, type ServiceRegistryLike } from './contract.js'
import { AndroidSandboxProvider, type SandboxProviderDeps } from './provider.js'

export const name = 'sandbox-android'

/** The provider needs no other service; `inject` stays empty on purpose. */
export const inject: readonly string[] = []

export interface SandboxPluginLogger {
  info?: (message: string) => void
  warn?: (message: string) => void
}

export interface SandboxPluginContext extends ServiceRegistryLike {
  logger?: SandboxPluginLogger
}

/** Register the live provider on the context; `provide` is cordis' public seam. */
export function registerSandbox(ctx: SandboxPluginContext, provider: AndroidSandboxProvider): void {
  if (typeof ctx.provide === 'function') {
    ctx.provide('sandbox', provider)
    return
  }
  if (typeof ctx.set === 'function') {
    ctx.set('sandbox', provider)
    return
  }
  throw new SandboxConfigError(
    'sandbox-android: the host context exposes neither ctx.provide nor ctx.set; cannot register the sandbox service',
  )
}

/**
 * Mount the provider. Cordis calls this with the parsed row config. Returning
 * void keeps the plugin lifecycle unambiguous (cordis treats a returned
 * function as a disposer).
 */
export function apply(ctx: SandboxPluginContext, config: AndroidSandboxConfig = {}, deps: SandboxProviderDeps = {}): void {
  const provider = new AndroidSandboxProvider(config, deps)
  provider.prepare()
  registerSandbox(ctx, provider)

  // Do not block boot on the probe, but do make the tier visible in logs early:
  // a device without Landlock must be obvious before the first tool call fails.
  void provider
    .probe()
    .then((probe) => {
      const line = `sandbox-android: ${provider.report().detail}`
      if (probe.enforcement === 'unusable') ctx.logger?.warn?.(line)
      else ctx.logger?.info?.(line)
    })
    .catch((error: unknown) => {
      ctx.logger?.warn?.(`sandbox-android: probe failed unexpectedly: ${error instanceof Error ? error.message : String(error)}`)
    })
}

export default apply
