/**
 * Implementation of `ctx.remoteTransport` (Task 09 §2.1).
 *
 * Enforces the architectural invariants across ALL built-in and third-party
 * transport providers:
 * 1. Dedicated `127.0.1.x` loopback isolation — `127.0.0.1` is NEVER handed to
 *    a remote transport, preventing Cookie/storage bleed with the local engine.
 * 2. No subpath reverse-proxy prefixes — `origin` must be a bare
 *    `http(s)://host[:port]` and `url` must stay at root `/` with zero `/..`
 *    traversal (root-cause fix for A-06).
 * 3. Clean plugin unloading — calling the disposer returned by `register()`
 *    removes the kind and closes every active session owned by that provider.
 *
 * @module @dsh-instant/dsh-remote-transport
 */

import { RemoteTransportError } from './errors.js';
import {
  isValidTunnelLoopbackIp,
  LoopbackAllocator,
  type LoopbackAllocatorOptions,
} from './loopback.js';
import {
  TRANSPORT_KIND_PATTERN,
  type RemoteHostTransportConfig,
  type RemoteTransportEndpoint,
  type RemoteTransportProvider,
  type RemoteTransportService,
  type RemoteTransportSession,
} from './types.js';

export interface RemoteTransportRegistryOptions extends LoopbackAllocatorOptions {}

/**
 * Validates that `endpoint` returned by a provider uses a bare `http(s)` origin,
 * has no subpath reverse-proxy prefix or path traversal, and obeys loopback
 * isolation rules.
 */
export function validateTransportEndpoint(
  endpoint: RemoteTransportEndpoint,
  options: {
    readonly requiresLoopback: boolean;
    readonly expectedLoopbackIp?: string;
    readonly extendedRange?: boolean;
  },
): { readonly url: string; readonly origin: string } {
  if (typeof endpoint.origin !== 'string' || typeof endpoint.url !== 'string') {
    throw new RemoteTransportError('INVALID_ENDPOINT', 'transport provider must return string url and origin');
  }
  if (typeof endpoint.close !== 'function') {
    throw new RemoteTransportError('INVALID_ENDPOINT', 'transport provider must return a close() function');
  }

  let parsedOrigin: URL;
  let parsedUrl: URL;
  try {
    parsedOrigin = new URL(endpoint.origin);
    parsedUrl = new URL(endpoint.url);
  } catch {
    throw new RemoteTransportError('INVALID_ENDPOINT', 'transport returned a malformed URL or origin');
  }

  if (parsedOrigin.protocol !== 'http:' && parsedOrigin.protocol !== 'https:') {
    throw new RemoteTransportError('INVALID_ENDPOINT', 'transport origin must use http:// or https://');
  }
  if (parsedOrigin.username !== '' || parsedOrigin.password !== '') {
    throw new RemoteTransportError('INVALID_ENDPOINT', 'transport origin must not contain userinfo');
  }
  if (parsedOrigin.pathname !== '/' || parsedOrigin.search !== '' || parsedOrigin.hash !== '') {
    throw new RemoteTransportError(
      'SUBPATH_PROXY_FORBIDDEN',
      'transport origin must be a bare scheme://host[:port] without path, query, or fragment',
    );
  }

  // Reject subpath reverse-proxy prefixes and path traversal (`..`, `%2e%2e`).
  if (parsedUrl.origin !== parsedOrigin.origin) {
    throw new RemoteTransportError('INVALID_ENDPOINT', 'transport url must match its declared origin');
  }
  if (parsedUrl.username !== '' || parsedUrl.password !== '') {
    throw new RemoteTransportError('INVALID_ENDPOINT', 'transport url must not contain userinfo');
  }
  const rawPath = extractRawPath(endpoint.url);
  if (rawPath !== '' && rawPath !== '/') {
    throw new RemoteTransportError(
      'SUBPATH_PROXY_FORBIDDEN',
      'subpath reverse-proxy prefixes are forbidden; remote hosts must bind a dedicated origin',
    );
  }
  if (parsedUrl.pathname !== '/') {
    throw new RemoteTransportError(
      'SUBPATH_PROXY_FORBIDDEN',
      'subpath reverse-proxy prefixes are forbidden; remote hosts must stay at origin root',
    );
  }

  const hostname = parsedOrigin.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (options.requiresLoopback) {
    if (hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1') {
      throw new RemoteTransportError(
        'LOOPBACK_FORBIDDEN',
        'tunnel transports must bind an isolated 127.0.1.x address, never 127.0.0.1 or localhost',
      );
    }
    if (!isValidTunnelLoopbackIp(hostname, { extendedRange: options.extendedRange === true })) {
      throw new RemoteTransportError(
        'LOOPBACK_FORBIDDEN',
        `tunnel transport bound "${hostname}", which is outside the dedicated tunnel loopback pool`,
      );
    }
    if (options.expectedLoopbackIp !== undefined && hostname !== options.expectedLoopbackIp) {
      throw new RemoteTransportError(
        'LOOPBACK_FORBIDDEN',
        `tunnel transport bound "${hostname}" instead of its allocated "${options.expectedLoopbackIp}"`,
      );
    }
  } else if (
    hostname === '127.0.0.1'
    || hostname === 'localhost'
    || hostname.endsWith('.localhost')
    || hostname === '::1'
    || hostname === '0.0.0.0'
    || hostname.startsWith('127.')
  ) {
    throw new RemoteTransportError(
      'LOOPBACK_FORBIDDEN',
      'direct remote transports must not target loopback or wildcard addresses',
    );
  }

  return { url: endpoint.url, origin: parsedOrigin.origin };
}

/** Extract the raw pathname segment before `?` or `#` so `/../` is caught before URL normalization. */
function extractRawPath(rawUrl: string): string {
  const afterScheme = rawUrl.indexOf('://');
  if (afterScheme === -1) return rawUrl;
  const pathStart = rawUrl.indexOf('/', afterScheme + 3);
  if (pathStart === -1) return '';
  const queryStart = rawUrl.indexOf('?', pathStart);
  const hashStart = rawUrl.indexOf('#', pathStart);
  let end = rawUrl.length;
  if (queryStart !== -1 && queryStart < end) end = queryStart;
  if (hashStart !== -1 && hashStart < end) end = hashStart;
  return rawUrl.slice(pathStart, end);
}

/**
 * In-memory registry implementing {@link RemoteTransportService}.
 */
export class RemoteTransportRegistry implements RemoteTransportService {
  readonly #providers = new Map<string, RemoteTransportProvider>();
  readonly #sessions = new Map<string, RemoteTransportSession>();
  readonly #allocator: LoopbackAllocator;
  readonly #extendedRange: boolean;

  constructor(options: RemoteTransportRegistryOptions = {}) {
    this.#extendedRange = options.extendedRange === true;
    this.#allocator = new LoopbackAllocator({ extendedRange: this.#extendedRange });
  }

  register(kind: string, provider: RemoteTransportProvider): () => void {
    if (typeof kind !== 'string' || !TRANSPORT_KIND_PATTERN.test(kind)) {
      throw new RemoteTransportError(
        'INVALID_KIND',
        `invalid transport kind "${String(kind)}"; must match ${TRANSPORT_KIND_PATTERN.source}`,
      );
    }
    if (typeof provider !== 'object' || provider === null || typeof provider.open !== 'function') {
      throw new RemoteTransportError('INVALID_KIND', `provider for "${kind}" must implement open()`);
    }
    if (this.#providers.has(kind)) {
      throw new RemoteTransportError('DUPLICATE_PROVIDER', `transport kind "${kind}" is already registered`);
    }

    this.#providers.set(kind, provider);
    let disposed = false;

    return () => {
      if (disposed) return;
      disposed = true;
      if (this.#providers.get(kind) === provider) {
        this.#providers.delete(kind);
      }
      // Clean up every active session opened by the unloaded transport provider.
      for (const session of [...this.#sessions.values()]) {
        if (session.kind === kind) {
          this.#sessions.delete(session.hostId);
          void session.close().catch(() => undefined);
        }
      }
    };
  }

  has(kind: string): boolean {
    return this.#providers.has(kind);
  }

  kinds(): readonly string[] {
    return [...this.#providers.keys()];
  }

  get(kind: string): RemoteTransportProvider | undefined {
    return this.#providers.get(kind);
  }

  allocateLoopbackIp(hostId: string, preferredIp?: string): string {
    return this.#allocator.allocate(hostId, preferredIp);
  }

  reserveLoopbackIp(hostId: string, ip: string): string {
    return this.#allocator.reserve(hostId, ip);
  }

  releaseLoopbackIp(hostId: string): boolean {
    return this.#allocator.release(hostId);
  }

  getLoopbackIp(hostId: string): string | undefined {
    return this.#allocator.get(hostId);
  }

  async open(hostConfig: RemoteHostTransportConfig, signal?: AbortSignal): Promise<RemoteTransportSession> {
    if (signal?.aborted) {
      throw new RemoteTransportError('ABORTED', 'transport open was aborted');
    }
    const provider = this.#providers.get(hostConfig.transportType);
    if (provider === undefined) {
      throw new RemoteTransportError(
        'UNKNOWN_TRANSPORT',
        `no transport provider is registered for "${hostConfig.transportType}"`,
      );
    }

    // Close any prior session for the same host before replacing it.
    await this.close(hostConfig.id);

    const requiresLoopback = provider.requiresLoopback === true;
    const allocatedIp = requiresLoopback
      ? this.#allocator.allocate(hostConfig.id, hostConfig.loopbackIp)
      : undefined;

    const effectiveConfig: RemoteHostTransportConfig = allocatedIp === undefined
      ? hostConfig
      : { ...hostConfig, loopbackIp: allocatedIp };

    let endpoint: RemoteTransportEndpoint;
    try {
      endpoint = await provider.open(effectiveConfig, signal);
    } catch (error) {
      if (error instanceof RemoteTransportError) throw error;
      if (signal?.aborted) {
        throw new RemoteTransportError('ABORTED', 'transport open was aborted', { cause: error });
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new RemoteTransportError('OPEN_FAILED', `failed to open "${hostConfig.transportType}" transport: ${message}`, {
        cause: error,
      });
    }

    let validated: { readonly url: string; readonly origin: string };
    try {
      validated = validateTransportEndpoint(endpoint, {
        requiresLoopback,
        ...(allocatedIp === undefined ? {} : { expectedLoopbackIp: allocatedIp }),
        extendedRange: this.#extendedRange,
      });
    } catch (error) {
      await Promise.resolve(endpoint.close()).catch(() => undefined);
      throw error;
    }

    // If the provider was unregistered while `open()` was in flight, tear down immediately.
    if (this.#providers.get(hostConfig.transportType) !== provider) {
      await Promise.resolve(endpoint.close()).catch(() => undefined);
      throw new RemoteTransportError(
        'UNKNOWN_TRANSPORT',
        `transport provider "${hostConfig.transportType}" was unloaded while opening`,
      );
    }

    let closed = false;
    const session: RemoteTransportSession = {
      hostId: hostConfig.id,
      kind: hostConfig.transportType,
      url: validated.url,
      origin: validated.origin,
      openedAt: new Date().toISOString(),
      ...(allocatedIp === undefined ? {} : { loopbackIp: allocatedIp }),
      ...(endpoint.reconnect === undefined
        ? {}
        : {
            reconnect: async (reconnectSignal?: AbortSignal): Promise<void> => {
              await endpoint.reconnect?.(reconnectSignal);
            },
          }),
      close: async (): Promise<void> => {
        if (closed) return;
        closed = true;
        if (this.#sessions.get(hostConfig.id) === session) {
          this.#sessions.delete(hostConfig.id);
        }
        await endpoint.close();
      },
    };

    this.#sessions.set(hostConfig.id, session);
    return session;
  }

  getSession(hostId: string): RemoteTransportSession | undefined {
    return this.#sessions.get(hostId);
  }

  listSessions(): readonly RemoteTransportSession[] {
    return [...this.#sessions.values()];
  }

  async close(hostId: string): Promise<void> {
    const existing = this.#sessions.get(hostId);
    if (existing === undefined) return;
    this.#sessions.delete(hostId);
    await existing.close();
  }

  async closeAll(): Promise<void> {
    const active = [...this.#sessions.values()];
    this.#sessions.clear();
    await Promise.allSettled(active.map((session) => session.close()));
  }
}
