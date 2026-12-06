/**
 * Built-in `ssh-tunnel` transport provider (Task 09 §2.2, S8).
 *
 * Establishes a pure-JS SSH2 connection (via `ssh2`, using Node's built-in
 * `node:crypto` with zero native binary dependency on Android) and binds a
 * local TCP forwarder strictly to the host's dedicated `127.0.1.x` loopback
 * address -> remote `127.0.0.1:<remotePort>`.
 *
 * Key invariants:
 * - Never binds `127.0.0.1` or `0.0.0.0` (each tunnel host owns its own
 *   `127.0.1.x` origin so WebView Cookies & `localStorage` stay 100% isolated).
 * - Keeps the local `net.Server` alive on the SAME `127.0.1.x:<port>` across
 *   Wi-Fi/5G handoffs and reconnects so WebView retains the remote host's
 *   signed session Cookie and `localStorage`.
 * - Tracks every active forwarded socket and destroys them on disconnect /
 *   reconnect / close so zero zombie TCP connections remain.
 * - Never writes private keys, passphrases, or passwords to `hosts.json` or logs.
 *
 * @module @dsh-instant/dsh-android-remote-hosts
 */

import net from 'node:net';
import type { Duplex } from 'node:stream';

import { Client as Ssh2Client, type ConnectConfig } from 'ssh2';

import type { SshTransportConfig } from '@dsh-instant/android-protocol';
import {
  RemoteTransportError,
  isValidTunnelLoopbackIp,
  type RemoteHostTransportConfig,
  type RemoteTransportEndpoint,
  type RemoteTransportProvider,
} from '@dsh-instant/dsh-remote-transport';

export const SSH_TUNNEL_TRANSPORT_KIND = 'ssh-tunnel' as const;

export type SshTunnelState = 'connecting' | 'connected' | 'reconnecting' | 'disconnected' | 'error';

export interface SshTunnelStateChange {
  readonly hostId: string;
  readonly state: SshTunnelState;
  readonly loopbackIp: string;
  readonly origin?: string;
  readonly message?: string;
}

/** Minimal SSH client interface so tests can inject a deterministic in-memory SSH engine. */
export interface SshClientLike {
  connect(config: ConnectConfig): void;
  forwardOut(
    srcIP: string,
    srcPort: number,
    dstIP: string,
    dstPort: number,
    callback: (error: Error | undefined, stream: Duplex) => void,
  ): void;
  end(): void;
  destroy(): void;
  on(event: 'ready', listener: () => void): this;
  on(event: 'error', listener: (error: Error) => void): this;
  on(event: 'close', listener: () => void): this;
  on(event: 'end', listener: () => void): this;
  removeAllListeners(event?: string): this;
}

export type SshClientFactory = () => SshClientLike;

export interface SshTunnelProviderOptions {
  /** Fetch a private key PEM in memory by Android Keystore `identityRef`. */
  readonly resolvePrivateKey?: (identityRef: string, signal?: AbortSignal) => Promise<string>;
  /** Invoked whenever a tunnel transitions state (wired to Kotlin shell notifications). */
  readonly onStateChange?: (change: SshTunnelStateChange) => void;
  /** Override the `ssh2` Client constructor (used by unit tests). */
  readonly createSshClient?: SshClientFactory;
  /** Override `net.createServer` (used by sandboxed unit tests for deterministic forwarding). */
  readonly createServer?: (connectionListener: (socket: net.Socket) => void) => net.Server;
  readonly keepaliveIntervalMs?: number;
  readonly keepaliveCountMax?: number;
  readonly connectTimeoutMs?: number;
  readonly reconnectBaseDelayMs?: number;
  readonly reconnectMaxDelayMs?: number;
}

export interface SshConnectivityTestParams {
  readonly sshHost: string;
  readonly sshPort: number;
  readonly sshUser: string;
  readonly remotePort: number;
  readonly identityRef?: string;
  readonly privateKeyPem?: string;
  readonly passphrase?: string;
  readonly password?: string;
}

export interface SshConnectivityTestResult {
  readonly ok: boolean;
  readonly sshConnected: boolean;
  readonly remotePortReachable: boolean;
  readonly latencyMs: number;
  readonly message?: string;
}

interface ResolvedSshAuth {
  readonly privateKey?: string;
  readonly passphrase?: string;
  readonly password?: string;
}

const DEFAULT_KEEPALIVE_MS = 15_000;
const DEFAULT_KEEPALIVE_MAX = 3;
const DEFAULT_CONNECT_TIMEOUT_MS = 20_000;
const DEFAULT_RECONNECT_BASE_MS = 1_500;
const DEFAULT_RECONNECT_MAX_MS = 30_000;

/** Default factory backed by pure-JS `ssh2`. */
export function defaultSshClientFactory(): SshClientLike {
  return new Ssh2Client() as unknown as SshClientLike;
}

/** Validate and normalize `SshTransportConfig` from a host config record. */
export function parseSshTransportConfig(raw: unknown): SshTransportConfig {
  if (typeof raw !== 'object' || raw === null) {
    throw new RemoteTransportError('INVALID_ENDPOINT', 'ssh-tunnel host requires transport configuration');
  }
  const record = raw as Record<string, unknown>;
  const sshHost = record['sshHost'];
  const sshPort = record['sshPort'] ?? 22;
  const sshUser = record['sshUser'];
  const remotePort = record['remotePort'] ?? 3080;
  const identityRef = record['identityRef'];
  const localPort = record['localPort'];

  if (typeof sshHost !== 'string' || sshHost.trim().length === 0 || sshHost.includes('@')) {
    throw new RemoteTransportError('INVALID_ENDPOINT', 'sshHost must be a valid hostname or IP without userinfo');
  }
  if (typeof sshPort !== 'number' || !Number.isInteger(sshPort) || sshPort < 1 || sshPort > 65535) {
    throw new RemoteTransportError('INVALID_ENDPOINT', 'sshPort must be an integer between 1 and 65535');
  }
  if (typeof sshUser !== 'string' || sshUser.trim().length === 0 || sshUser.length > 32) {
    throw new RemoteTransportError('INVALID_ENDPOINT', 'sshUser must be a non-empty username');
  }
  if (typeof remotePort !== 'number' || !Number.isInteger(remotePort) || remotePort < 1024 || remotePort > 65535) {
    throw new RemoteTransportError('INVALID_ENDPOINT', 'remotePort must be an integer between 1024 and 65535');
  }
  if (identityRef !== undefined && (typeof identityRef !== 'string' || identityRef.trim().length === 0)) {
    throw new RemoteTransportError('INVALID_ENDPOINT', 'identityRef must be a non-empty key alias');
  }
  if (localPort !== undefined && (typeof localPort !== 'number' || !Number.isInteger(localPort) || localPort < 1024 || localPort > 65535)) {
    throw new RemoteTransportError('INVALID_ENDPOINT', 'localPort must be an integer between 1024 and 65535');
  }

  return {
    sshHost: sshHost.trim(),
    sshPort,
    sshUser: sshUser.trim(),
    remotePort,
    ...(identityRef === undefined ? {} : { identityRef: identityRef.trim() }),
    ...(localPort === undefined ? {} : { localPort }),
  };
}

/**
 * Create the built-in `ssh-tunnel` provider registered onto `ctx.remoteTransport`.
 */
export function createSshTunnelTransportProvider(
  options: SshTunnelProviderOptions = {},
): RemoteTransportProvider {
  const createSshClient = options.createSshClient ?? defaultSshClientFactory;
  const keepaliveIntervalMs = options.keepaliveIntervalMs ?? DEFAULT_KEEPALIVE_MS;
  const keepaliveCountMax = options.keepaliveCountMax ?? DEFAULT_KEEPALIVE_MAX;
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? DEFAULT_RECONNECT_BASE_MS;
  const reconnectMaxDelayMs = options.reconnectMaxDelayMs ?? DEFAULT_RECONNECT_MAX_MS;

  return {
    label: 'SSH Tunnel',
    requiresLoopback: true,

    async open(hostConfig: RemoteHostTransportConfig, signal?: AbortSignal): Promise<RemoteTransportEndpoint> {
      if (signal?.aborted) {
        throw new RemoteTransportError('ABORTED', 'ssh-tunnel open was aborted');
      }

      const loopbackIp = hostConfig.loopbackIp;
      if (typeof loopbackIp !== 'string' || !isValidTunnelLoopbackIp(loopbackIp)) {
        throw new RemoteTransportError(
          'LOOPBACK_FORBIDDEN',
          'ssh-tunnel requires a dedicated 127.0.1.x loopback IP and must never bind 127.0.0.1',
        );
      }

      const config = parseSshTransportConfig(hostConfig.transport);
      const auth = await resolveAuth(config.identityRef, hostConfig.runtimeSecrets, options.resolvePrivateKey, signal);

      const emitState = (state: SshTunnelState, origin?: string, message?: string): void => {
        options.onStateChange?.({
          hostId: hostConfig.id,
          state,
          loopbackIp,
          ...(origin === undefined ? {} : { origin }),
          ...(message === undefined ? {} : { message }),
        });
      };

      emitState('connecting');

      const activeSockets = new Set<net.Socket>();
      const activeStreams = new Set<Duplex>();
      let sshClient: SshClientLike | undefined;
      let sshReady = false;
      let closed = false;
      let reconnectAttempt = 0;
      let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
      let inFlightConnect: Promise<void> | undefined;
      let origin = '';

      const destroyActiveChannels = (): void => {
        for (const socket of [...activeSockets]) {
          activeSockets.delete(socket);
          socket.destroy();
        }
        for (const stream of [...activeStreams]) {
          activeStreams.delete(stream);
          stream.destroy();
        }
      };

      const clearReconnectTimer = (): void => {
        if (reconnectTimer !== undefined) {
          clearTimeout(reconnectTimer);
          reconnectTimer = undefined;
        }
      };

      const scheduleReconnect = (): void => {
        if (closed || reconnectTimer !== undefined) return;
        const delay = Math.min(reconnectBaseDelayMs * 2 ** reconnectAttempt, reconnectMaxDelayMs);
        reconnectAttempt += 1;
        emitState('reconnecting', origin || undefined);
        reconnectTimer = setTimeout(() => {
          reconnectTimer = undefined;
          if (closed) return;
          void establishSsh().catch(() => {
            if (!closed) scheduleReconnect();
          });
        }, delay);
        reconnectTimer.unref?.();
      };

      const establishSsh = async (connectSignal?: AbortSignal): Promise<void> => {
        if (closed) return;
        if (inFlightConnect !== undefined) return inFlightConnect;

        inFlightConnect = (async () => {
          clearReconnectTimer();
          destroyActiveChannels();
          if (sshClient !== undefined) {
            const old = sshClient;
            sshClient = undefined;
            sshReady = false;
            old.removeAllListeners();
            try {
              old.destroy();
            } catch {
              // Best-effort teardown of stale client.
            }
          }

          // Re-resolve private key on reconnect if backed by Keystore (so auth stays fresh).
          const latestAuth = config.identityRef !== undefined && options.resolvePrivateKey !== undefined
            ? await resolveAuth(config.identityRef, hostConfig.runtimeSecrets, options.resolvePrivateKey, connectSignal)
            : auth;

          const client = await connectSshClient(
            createSshClient,
            {
              host: config.sshHost,
              port: config.sshPort,
              username: config.sshUser,
              readyTimeout: connectTimeoutMs,
              keepaliveInterval: keepaliveIntervalMs,
              keepaliveCountMax,
              ...(latestAuth.privateKey === undefined ? {} : { privateKey: latestAuth.privateKey }),
              ...(latestAuth.passphrase === undefined ? {} : { passphrase: latestAuth.passphrase }),
              ...(latestAuth.password === undefined ? {} : { password: latestAuth.password }),
            },
            connectSignal,
          );

          if (closed) {
            client.destroy();
            return;
          }

          sshClient = client;
          sshReady = true;
          reconnectAttempt = 0;

          const onLost = (error?: Error): void => {
            if (sshClient !== client) return;
            sshClient = undefined;
            sshReady = false;
            destroyActiveChannels();
            if (closed) return;
            if (error !== undefined) {
              emitState('reconnecting', origin || undefined, sanitizeSshError(error));
            }
            scheduleReconnect();
          };

          client.on('error', (error) => onLost(error));
          client.on('close', () => onLost());
          client.on('end', () => onLost());

          if (origin !== '') {
            emitState('connected', origin);
          }
        })().finally(() => {
          inFlightConnect = undefined;
        });

        return inFlightConnect;
      };

      // Step 1: Establish the initial SSH session before binding the local forwarder.
      try {
        await establishSsh(signal);
      } catch (error) {
        emitState('error', undefined, sanitizeSshError(error));
        throw error;
      }

      // Step 2: Bind local TCP listener strictly to the host's dedicated 127.0.1.x IP.
      const makeServer = options.createServer ?? ((listener: (socket: net.Socket) => void) => net.createServer(listener));
      const server = makeServer((localSocket) => {
        if (closed) {
          localSocket.destroy();
          return;
        }
        activeSockets.add(localSocket);
        localSocket.once('close', () => {
          activeSockets.delete(localSocket);
        });
        localSocket.on('error', () => {
          localSocket.destroy();
        });

        const client = sshClient;
        if (client === undefined || !sshReady) {
          localSocket.destroy();
          if (!closed) scheduleReconnect();
          return;
        }

        const srcIp = localSocket.remoteAddress ?? loopbackIp;
        const srcPort = localSocket.remotePort ?? 0;

        client.forwardOut(srcIp, srcPort, '127.0.0.1', config.remotePort, (err, stream) => {
          if (err !== undefined || stream === undefined || closed || localSocket.destroyed) {
            localSocket.destroy();
            stream?.destroy();
            return;
          }
          activeStreams.add(stream);
          stream.once('close', () => {
            activeStreams.delete(stream);
            if (!localSocket.destroyed) localSocket.destroy();
          });
          stream.on('error', () => {
            if (!localSocket.destroyed) localSocket.destroy();
          });
          localSocket.once('close', () => {
            if (!stream.destroyed) stream.destroy();
          });
          localSocket.pipe(stream).pipe(localSocket);
        });
      });

      let boundPort: number;
      try {
        boundPort = await bindLoopbackServer(server, loopbackIp, config.localPort);
      } catch (error) {
        closed = true;
        clearReconnectTimer();
        sshClient?.destroy();
        sshClient = undefined;
        emitState('error', undefined, sanitizeSshError(error));
        throw new RemoteTransportError(
          'OPEN_FAILED',
          `failed to bind dedicated loopback ${loopbackIp}: ${sanitizeSshError(error)}`,
          { cause: error },
        );
      }

      origin = `http://${loopbackIp}:${String(boundPort)}`;
      emitState('connected', origin);

      return {
        url: origin,
        origin,
        async reconnect(reconnectSignal?: AbortSignal): Promise<void> {
          if (closed) return;
          reconnectAttempt = 0;
          emitState('reconnecting', origin);
          try {
            await establishSsh(reconnectSignal);
          } catch (error) {
            emitState('error', origin, sanitizeSshError(error));
            scheduleReconnect();
            throw error;
          }
        },
        async close(): Promise<void> {
          if (closed) return;
          closed = true;
          clearReconnectTimer();
          destroyActiveChannels();
          if (sshClient !== undefined) {
            const current = sshClient;
            sshClient = undefined;
            sshReady = false;
            current.removeAllListeners();
            try {
              current.end();
              current.destroy();
            } catch {
              // Ignore teardown errors.
            }
          }
          await new Promise<void>((resolve) => {
            server.close(() => resolve());
          });
          emitState('disconnected', origin);
        },
      };
    },
  };
}

/**
 * Test SSH authentication and remote `127.0.0.1:<remotePort>` reachability
 * before saving a tunnel host. Tears down the test connection immediately.
 */
export async function testSshTunnelConnectivity(
  params: SshConnectivityTestParams,
  options: Pick<SshTunnelProviderOptions, 'resolvePrivateKey' | 'createSshClient' | 'connectTimeoutMs'> = {},
  signal?: AbortSignal,
): Promise<SshConnectivityTestResult> {
  const started = Date.now();
  const createSshClient = options.createSshClient ?? defaultSshClientFactory;
  const connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;

  const config = parseSshTransportConfig({
    sshHost: params.sshHost,
    sshPort: params.sshPort,
    sshUser: params.sshUser,
    remotePort: params.remotePort,
    ...(params.identityRef === undefined ? {} : { identityRef: params.identityRef }),
  });

  let client: SshClientLike | undefined;
  try {
    const auth = await resolveAuth(
      config.identityRef,
      {
        ...(params.privateKeyPem === undefined ? {} : { privateKeyPem: params.privateKeyPem }),
        ...(params.passphrase === undefined ? {} : { passphrase: params.passphrase }),
        ...(params.password === undefined ? {} : { password: params.password }),
      },
      options.resolvePrivateKey,
      signal,
    );

    client = await connectSshClient(
      createSshClient,
      {
        host: config.sshHost,
        port: config.sshPort,
        username: config.sshUser,
        readyTimeout: connectTimeoutMs,
        ...(auth.privateKey === undefined ? {} : { privateKey: auth.privateKey }),
        ...(auth.passphrase === undefined ? {} : { passphrase: auth.passphrase }),
        ...(auth.password === undefined ? {} : { password: auth.password }),
      },
      signal,
    );

    const reachable = await new Promise<boolean>((resolve) => {
      client!.forwardOut('127.0.0.1', 0, '127.0.0.1', config.remotePort, (err, stream) => {
        if (err !== undefined || stream === undefined) {
          resolve(false);
          return;
        }
        stream.destroy();
        resolve(true);
      });
    });

    return {
      ok: reachable,
      sshConnected: true,
      remotePortReachable: reachable,
      latencyMs: Date.now() - started,
      ...(reachable ? {} : { message: `SSH connected, but remote 127.0.0.1:${String(config.remotePort)} refused connection` }),
    };
  } catch (error) {
    return {
      ok: false,
      sshConnected: false,
      remotePortReachable: false,
      latencyMs: Date.now() - started,
      message: sanitizeSshError(error),
    };
  } finally {
    if (client !== undefined) {
      client.removeAllListeners();
      try {
        client.end();
        client.destroy();
      } catch {
        // Ignore teardown errors.
      }
    }
  }
}

async function resolveAuth(
  identityRef: string | undefined,
  runtimeSecrets: Readonly<Record<string, unknown>> | undefined,
  resolvePrivateKey: ((identityRef: string, signal?: AbortSignal) => Promise<string>) | undefined,
  signal?: AbortSignal,
): Promise<ResolvedSshAuth> {
  const inlineKey = typeof runtimeSecrets?.['privateKeyPem'] === 'string' && runtimeSecrets['privateKeyPem'].trim().length > 0
    ? runtimeSecrets['privateKeyPem']
    : undefined;
  const passphrase = typeof runtimeSecrets?.['passphrase'] === 'string' && runtimeSecrets['passphrase'].length > 0
    ? runtimeSecrets['passphrase']
    : undefined;
  const password = typeof runtimeSecrets?.['password'] === 'string' && runtimeSecrets['password'].length > 0
    ? runtimeSecrets['password']
    : undefined;

  let privateKey = inlineKey;
  if (privateKey === undefined && identityRef !== undefined) {
    if (resolvePrivateKey === undefined) {
      throw new RemoteTransportError(
        'OPEN_FAILED',
        `SSH key "${identityRef}" requires the Android Keystore capability provider`,
      );
    }
    privateKey = await resolvePrivateKey(identityRef, signal);
  }

  if (privateKey === undefined && password === undefined) {
    throw new RemoteTransportError(
      'OPEN_FAILED',
      'SSH tunnel requires either an Android Keystore SSH private key or a password',
    );
  }

  return {
    ...(privateKey === undefined ? {} : { privateKey }),
    ...(passphrase === undefined ? {} : { passphrase }),
    ...(password === undefined ? {} : { password }),
  };
}

function connectSshClient(
  createSshClient: SshClientFactory,
  config: ConnectConfig,
  signal?: AbortSignal,
): Promise<SshClientLike> {
  return new Promise<SshClientLike>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new RemoteTransportError('ABORTED', 'SSH connection aborted'));
      return;
    }

    const client = createSshClient();
    let settled = false;

    const cleanup = (): void => {
      signal?.removeEventListener('abort', onAbort);
    };

    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      client.removeAllListeners();
      client.destroy();
      reject(new RemoteTransportError('ABORTED', 'SSH connection aborted'));
    };

    signal?.addEventListener('abort', onAbort, { once: true });

    client.on('ready', () => {
      if (settled) return;
      settled = true;
      cleanup();
      client.removeAllListeners('error');
      client.removeAllListeners('close');
      resolve(client);
    });

    client.on('error', (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      client.removeAllListeners();
      client.destroy();
      reject(new RemoteTransportError('OPEN_FAILED', `SSH connection failed: ${sanitizeSshError(error)}`, { cause: error }));
    });

    client.on('close', () => {
      if (settled) return;
      settled = true;
      cleanup();
      client.removeAllListeners();
      reject(new RemoteTransportError('OPEN_FAILED', 'SSH connection closed before authentication completed'));
    });

    try {
      client.connect(config);
    } catch (error) {
      if (settled) return;
      settled = true;
      cleanup();
      client.removeAllListeners();
      client.destroy();
      reject(new RemoteTransportError('OPEN_FAILED', `SSH connect error: ${sanitizeSshError(error)}`, { cause: error }));
    }
  });
}

async function bindLoopbackServer(
  server: net.Server,
  loopbackIp: string,
  preferredPort?: number,
): Promise<number> {
  const tryListen = (port: number): Promise<number> => new Promise((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException): void => {
      server.removeListener('listening', onListening);
      reject(error);
    };
    const onListening = (): void => {
      server.removeListener('error', onError);
      const addr = server.address();
      if (addr === null || typeof addr === 'string') {
        reject(new Error('unexpected non-TCP listener address'));
        return;
      }
      resolve(addr.port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen({ host: loopbackIp, port, exclusive: true });
  });

  if (preferredPort !== undefined) {
    try {
      return await tryListen(preferredPort);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'EADDRINUSE') throw error;
      // Preferred port was occupied; fall back to an ephemeral port on the same 127.0.1.x IP.
      return tryListen(0);
    }
  }
  return tryListen(0);
}

/** Ensure error diagnostics never echo private keys, passphrases, or tokens. */
function sanitizeSshError(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw
    .replace(/-----BEGIN [A-Z0-9 ]+-----[\s\S]*?-----END [A-Z0-9 ]+-----/g, '<redacted-key>')
    .replace(/(token|password|passphrase|secret|cookie)[=:\s]+\S+/gi, '$1=<redacted>')
    .slice(0, 300);
}
