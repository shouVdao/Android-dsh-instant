/**
 * `@dsh-instant/dsh-remote-transport` — Cordis Service Definition and pluggable
 * provider registry for `ctx.remoteTransport` (Task 09 §2.1).
 *
 * Mounts `ctx.remoteTransport` on the host context via `ctx.provide` inside
 * `ctx.effect`, so unloading tears down every active transport session cleanly.
 *
 * @module @dsh-instant/dsh-remote-transport
 */

import { RemoteTransportRegistry, type RemoteTransportRegistryOptions } from './service.js';
import { REMOTE_TRANSPORT_SERVICE_NAME } from './types.js';

export {
  REMOTE_TRANSPORT_ERROR_CODES,
  RemoteTransportError,
  type RemoteTransportErrorCode,
} from './errors.js';
export {
  LoopbackAllocator,
  hashHostIdToSlot,
  isValidTunnelLoopbackIp,
  type LoopbackAllocatorOptions,
} from './loopback.js';
export {
  RemoteTransportRegistry,
  validateTransportEndpoint,
  type RemoteTransportRegistryOptions,
} from './service.js';
export {
  REMOTE_TRANSPORT_SERVICE_NAME,
  TRANSPORT_KIND_PATTERN,
  type RemoteHostTransportConfig,
  type RemoteTransportContext,
  type RemoteTransportEndpoint,
  type RemoteTransportProvider,
  type RemoteTransportService,
  type RemoteTransportSession,
} from './types.js';

/** Stable Cordis plugin name. */
export const name = 'remote-transport';

/** This seam provides `remoteTransport` with zero upstream dependencies. */
export const inject = [] as const;

/** Minimal structural Cordis context used by this plugin. */
export interface RemoteTransportPluginContext {
  provide(name: string, value: unknown): () => void;
  effect(callback: () => (() => void | Promise<void>) | void, label?: string): () => void;
}

export type Config = RemoteTransportRegistryOptions;

/** Mount `ctx.remoteTransport` and dispose all open transports on plugin unload. */
export function apply(ctx: RemoteTransportPluginContext, config: Config = {}): void {
  const registry = new RemoteTransportRegistry(config);
  ctx.effect(() => {
    const disposeService = ctx.provide(REMOTE_TRANSPORT_SERVICE_NAME, registry);
    return async () => {
      disposeService();
      await registry.closeAll();
    };
  }, 'remote-transport: service');
}
