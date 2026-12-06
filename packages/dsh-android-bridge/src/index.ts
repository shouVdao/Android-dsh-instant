/**
 * `@dsh-instant/dsh-android-bridge` — Provider of the `android` service.
 *
 * Connects to the Kotlin capability host over the app-private Unix socket and
 * registers a fully typed {@link AndroidCapabilityApi} via `ctx.provide`. On
 * plugin unload the effect disposes the service, closes the channel, and
 * rejects every in-flight request, so a hot reload never leaves a stale
 * service behind.
 *
 * @module @dsh-instant/dsh-android-bridge
 */

import { IPC_LIMITS } from '@dsh-instant/android-protocol';

import {
  ANDROID_HOST_ACTIVATE_EVENT,
  ANDROID_NETWORK_CHANGED_EVENT,
  ANDROID_NOTIFICATION_CLICKED_EVENT,
  ANDROID_SERVICE_NAME,
  AndroidCapabilityError,
} from '@dsh-instant/dsh-android';

import { createAndroidCapabilityApi, type CapabilityApiBundle } from './api.js';
import { CapabilityClient } from './client.js';
import { CAPABILITY_EVENTS } from './frames.js';
import { createSocketTransport, type CapabilityTransportFactory } from './transport.js';

export { CapabilityClient, type CapabilityClientOptions, type CapabilityRequestOptions } from './client.js';
export {
  CAPABILITY_EVENTS,
  CAPABILITY_METHODS,
  CAPABILITY_PROTOCOL_VERSION,
  FrameLineReader,
  capabilityErrorFromWire,
  encodeCapabilityFrame,
  parseCapabilityFrame,
  type CapabilityEventFrame,
  type CapabilityFrame,
  type CapabilityMethod,
  type CapabilityRequestFrame,
  type CapabilityResponseFrame,
} from './frames.js';
export {
  CAPABILITY_MAX_FRAME_BYTES,
  createSocketTransport,
  type CapabilityTransport,
  type CapabilityTransportFactory,
  type SocketTransportOptions,
} from './transport.js';
export {
  createAndroidCapabilityApi,
  type CapabilityApiBundle,
  type CapabilityApiOptions,
} from './api.js';

/** Stable Cordis plugin name. */
export const name = 'android-bridge';

/** The provider requires no services; it installs the `android` service. */
export const inject = [] as const;

/**
 * Minimal structural Cordis context used by this Provider.
 *
 * Declared locally (no `@deepseek-ai/*` import) so the package typechecks
 * against the repo's plugin pattern; the host mounts it through
 * `ctx.plugin(module, config)`.
 */
export interface AndroidBridgeContext {
  provide(name: string, value: unknown): () => void;
  effect(callback: () => (() => void | Promise<void>) | void, label?: string): () => void;
  emit(event: string, ...args: unknown[]): unknown;
}

export interface Config {
  /**
   * Absolute path of the Kotlin capability socket. Defaults to
   * `DSH_ANDROID_CAPABILITY_SOCKET`; when neither is present the service is
   * provided but every request fails with `UNAVAILABLE` (never a hard crash).
   */
  readonly socketPath?: string;
  /**
   * Pre-built transport, injected by the host bootstrap (or tests). Takes
   * precedence over `socketPath`.
   */
  readonly transport?: CapabilityTransportFactory;
  readonly defaultTimeoutMs?: number;
  readonly maxTimeoutMs?: number;
  readonly connectRetries?: number;
  readonly connectRetryDelayMs?: number;
  readonly connectTimeoutMs?: number;
  /** Connect during apply instead of lazily on the first request (default true). */
  readonly eagerConnect?: boolean;
}

/** Resolve the socket path from config or the host bootstrap environment. */
export function resolveSocketPath(config: Config = {}): string | undefined {
  if (config.socketPath !== undefined && config.socketPath.length > 0) return config.socketPath;
  const fromEnv = process.env['DSH_ANDROID_CAPABILITY_SOCKET'];
  return fromEnv !== undefined && fromEnv.length > 0 ? fromEnv : undefined;
}

/** Build the transport factory used by {@link apply}; exported for tests. */
export function createTransportFactory(config: Config = {}): CapabilityTransportFactory {
  const socketPath = resolveSocketPath(config);
  if (socketPath === undefined) {
    return {
      connect: () =>
        Promise.reject(
          new AndroidCapabilityError(
            'UNAVAILABLE',
            'Android capability socket path is not configured (set DSH_ANDROID_CAPABILITY_SOCKET)',
            { retryable: true },
          ),
        ),
    };
  }
  return createSocketTransport({
    socketPath,
    ...(config.connectRetries === undefined ? {} : { connectRetries: config.connectRetries }),
    ...(config.connectRetryDelayMs === undefined
      ? {}
      : { connectRetryDelayMs: config.connectRetryDelayMs }),
    ...(config.connectTimeoutMs === undefined ? {} : { connectTimeoutMs: config.connectTimeoutMs }),
  });
}

/** Provider entry point mounted by the bundle. */
export function apply(ctx: AndroidBridgeContext, config: Config = {}): void {
  const client = new CapabilityClient({
    transport: config.transport ?? createTransportFactory(config),
    ...(config.defaultTimeoutMs === undefined ? {} : { defaultTimeoutMs: config.defaultTimeoutMs }),
    ...(config.maxTimeoutMs === undefined ? {} : { maxTimeoutMs: config.maxTimeoutMs }),
  });
  const bundle: CapabilityApiBundle = createAndroidCapabilityApi(client);

  ctx.effect(() => {
    const disposeService = ctx.provide(ANDROID_SERVICE_NAME, bundle.api);
    const unsubscribers: (() => void)[] = [];

    unsubscribers.push(
      client.onEvent((event) => {
        switch (event.event) {
          case CAPABILITY_EVENTS.notificationClicked: {
            const click = bundle.parseNotificationClick(event.payload);
            if (click !== undefined) ctx.emit(ANDROID_NOTIFICATION_CLICKED_EVENT, click);
            return;
          }
          case CAPABILITY_EVENTS.shareReceived: {
            bundle.dispatchShare(event.payload);
            return;
          }
          case CAPABILITY_EVENTS.hostActivate: {
            const activation = bundle.dispatchHostActivate(event.payload);
            if (activation !== undefined) ctx.emit(ANDROID_HOST_ACTIVATE_EVENT, activation);
            return;
          }
          case CAPABILITY_EVENTS.networkChanged: {
            const network = bundle.dispatchNetworkChanged(event.payload);
            if (network !== undefined) ctx.emit(ANDROID_NETWORK_CHANGED_EVENT, network);
            return;
          }
          default:
            return;
        }
      }),
    );

    if (config.eagerConnect !== false) {
      // Connection failures are reported per request as UNAVAILABLE; eager
      // connect only shortens first-use latency and must never crash the host.
      void client.connect().catch(() => undefined);
    }

    return () => {
      for (const unsubscribe of unsubscribers) unsubscribe();
      disposeService();
      client.dispose();
    };
  }, 'android-capability-bridge');
}

/** Default request timeout surfaced for hosts that build the config. */
export const DEFAULT_ANDROID_BRIDGE_TIMEOUT_MS = IPC_LIMITS.defaultTimeoutMs;
