/**
 * Public type surface of `ctx.remoteTransport` (Task 09 §2.1).
 *
 * Any built-in or third-party Cordis plugin (such as `direct`, `ssh-tunnel`,
 * or a future `relay` / `webrtc` / `tailscale` plugin) can register a
 * transport provider onto `ctx.remoteTransport` and receive a disposer.
 *
 * @module @dsh-instant/dsh-remote-transport
 */

/** Stable Cordis service name provided by `@dsh-instant/dsh-remote-transport`. */
export const REMOTE_TRANSPORT_SERVICE_NAME = 'remoteTransport';

/** Pattern for valid transport kind identifiers (e.g. `direct`, `ssh-tunnel`, `relay`). */
export const TRANSPORT_KIND_PATTERN = /^[a-z][a-z0-9-]{1,31}$/;

/**
 * Host configuration handed to a transport provider's `open()` method.
 *
 * Providers must never expect persisted plaintext secrets in `transport`;
 * ephemeral runtime credentials (such as an in-memory passphrase or key
 * resolver) belong in `runtimeSecrets` and are never written to disk.
 */
export interface RemoteHostTransportConfig {
  readonly id: string;
  readonly name: string;
  readonly transportType: string;
  /** Bare `scheme://host[:port]` origin (for `direct` or custom direct transports). */
  readonly origin?: string;
  /** Dedicated `127.0.1.x` loopback IP assigned to this host (for tunnel transports). */
  readonly loopbackIp?: string;
  /** Remote origin reached behind a tunnel (e.g. `http://127.0.0.1:3080`). */
  readonly remoteOrigin?: string;
  /** Transport-specific non-secret metadata persisted in `hosts.json`. */
  readonly transport?: Readonly<Record<string, unknown>>;
  /**
   * Ephemeral, in-memory-only credentials for the current `open()` call
   * (never persisted or logged).
   */
  readonly runtimeSecrets?: Readonly<Record<string, unknown>>;
}

/** Endpoint handle returned by a transport provider's `open()` method. */
export interface RemoteTransportEndpoint {
  /**
   * URL the WebView navigates to (must share `origin` and must NOT use a
   * subpath reverse-proxy prefix). May carry an ephemeral one-shot query/hash
   * only when explicitly returned by a one-shot login flow.
   */
  readonly url: string;
  /** Canonical bare `http(s)://host[:port]` origin for WebView isolation. */
  readonly origin: string;
  /** Tear down the transport (sockets, tunnels, listeners) cleanly. */
  close(): Promise<void>;
  /** Optional reconnect hook for stateful tunnel transports. */
  reconnect?(signal?: AbortSignal): Promise<void>;
}

/** Active session tracked by `ctx.remoteTransport`. */
export interface RemoteTransportSession extends RemoteTransportEndpoint {
  readonly hostId: string;
  readonly kind: string;
  readonly openedAt: string;
  /** Dedicated `127.0.1.x` address when this transport binds a local listener. */
  readonly loopbackIp?: string;
}

/** Contract implemented by each transport plugin (`direct`, `ssh-tunnel`, `relay`, ...). */
export interface RemoteTransportProvider {
  /** Human-readable display name for UI pickers. */
  readonly label?: string;
  /**
   * Whether this provider binds a local loopback listener (true for `ssh-tunnel`,
   * `relay`, `webrtc`; false for `direct`). When true, `ctx.remoteTransport`
   * allocates a dedicated `127.0.1.x` IP and forbids binding `127.0.0.1`.
   */
  readonly requiresLoopback?: boolean;
  /** Open the transport for `hostConfig` and return its reachable endpoint. */
  open(
    hostConfig: RemoteHostTransportConfig,
    signal?: AbortSignal,
  ): Promise<RemoteTransportEndpoint>;
}

/** Complete `ctx.remoteTransport` Cordis service interface. */
export interface RemoteTransportService {
  /** Register a provider for `kind`; returns an idempotent disposer. */
  register(kind: string, provider: RemoteTransportProvider): () => void;
  /** True when a provider is registered for `kind`. */
  has(kind: string): boolean;
  /** List all currently registered transport kinds. */
  kinds(): readonly string[];
  /** Look up a registered provider by kind. */
  get(kind: string): RemoteTransportProvider | undefined;
  /** Open (or replace) a transport session for `hostConfig`. */
  open(hostConfig: RemoteHostTransportConfig, signal?: AbortSignal): Promise<RemoteTransportSession>;
  /** Return the currently open session for `hostId`, if any. */
  getSession(hostId: string): RemoteTransportSession | undefined;
  /** List all currently open sessions. */
  listSessions(): readonly RemoteTransportSession[];
  /** Close and remove the open session for `hostId`. */
  close(hostId: string): Promise<void>;
  /** Close every active transport session. */
  closeAll(): Promise<void>;
  /** Allocate or fetch the deterministic `127.0.1.x` IP for `hostId`. */
  allocateLoopbackIp(hostId: string, preferredIp?: string): string;
  /** Reserve a persisted `127.0.1.x` IP for `hostId`. */
  reserveLoopbackIp(hostId: string, ip: string): string;
  /** Release the loopback IP held by `hostId`. */
  releaseLoopbackIp(hostId: string): boolean;
  /** Inspect the loopback IP currently assigned to `hostId`, if any. */
  getLoopbackIp(hostId: string): string | undefined;
}

/** Minimal structural Cordis context for consumers injecting `remoteTransport`. */
export interface RemoteTransportContext {
  readonly remoteTransport: RemoteTransportService;
}
