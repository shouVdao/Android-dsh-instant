/**
 * `@dsh-instant/dsh-android-remote-hosts` — Host half of the built-in Remote Hosts
 * Cordis plugin (Task 09).
 *
 * Registers the built-in `direct` and `ssh-tunnel` transport providers onto
 * `ctx.remoteTransport`, manages the secret-free `hosts.json` metadata store,
 * syncs bidirectionally with the Kotlin shell via `ctx.android.hosts`, and
 * exposes authenticated `/remote-hosts/*` HTTP routes for the Client half.
 *
 * @module @dsh-instant/dsh-android-remote-hosts
 */

import type { IncomingMessage, ServerResponse } from 'node:http';

import {
  ANDROID_HOST_ACTIVATE_EVENT,
  ANDROID_NETWORK_CHANGED_EVENT,
  type AndroidCapabilityApi,
  type AndroidHostActivateEvent,
  type AndroidNetworkChangedEvent,
  type AndroidProfileMode,
} from '@dsh-instant/dsh-android';
import {
  REMOTE_TRANSPORT_SERVICE_NAME,
  RemoteTransportError,
  type RemoteTransportService,
} from '@dsh-instant/dsh-remote-transport';

import { RemoteHostsManager } from './manager.js';
import { HostRegistryStore } from './registry.js';
import { DIRECT_TRANSPORT_KIND, createDirectTransportProvider } from './transports/direct.js';
import {
  SSH_TUNNEL_TRANSPORT_KIND,
  createSshTunnelTransportProvider,
  type SshClientFactory,
} from './transports/ssh-tunnel.js';

export {
  RemoteHostsManager,
  type ActiveHostTunnelStatus,
  type AddDirectHostInput,
  type AddSshTunnelHostInput,
  type RemoteHostsManagerOptions,
  type RemoteHostsStatePayload,
  type ScanQrResult,
  type SwitchHostResult,
} from './manager.js';
export { HostRegistryStore, resolveDefaultHostsFilePath, type HostRegistryStoreOptions } from './registry.js';
export { DIRECT_TRANSPORT_KIND, createDirectTransportProvider } from './transports/direct.js';
export {
  SSH_TUNNEL_TRANSPORT_KIND,
  createSshTunnelTransportProvider,
  defaultSshClientFactory,
  parseSshTransportConfig,
  testSshTunnelConnectivity,
  type SshClientFactory,
  type SshClientLike,
  type SshConnectivityTestParams,
  type SshConnectivityTestResult,
  type SshTunnelProviderOptions,
  type SshTunnelState,
  type SshTunnelStateChange,
} from './transports/ssh-tunnel.js';
export {
  parseQrLoginUrl,
  parseRemoteHostUrl,
  seedHostId,
  validateDirectOrigin,
  type DirectLoginMode,
  type ParsedRemoteUrlResult,
} from './url.js';

/** Stable Cordis plugin name. */
export const name = 'android-remote-hosts';

/** Required services; `android` is injected optionally so the plugin also runs in desktop/test hosts. */
export const inject = ['webServer', REMOTE_TRANSPORT_SERVICE_NAME] as const;

const MAX_JSON_BODY_BYTES = 128 * 1024;

export interface RemoteHostsWebServer {
  register(route: {
    readonly kind: 'exact';
    readonly path: string;
    readonly auth: 'required';
    readonly handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void;
  }): () => void;
}

export interface RemoteHostsPluginContext {
  readonly webServer: RemoteHostsWebServer;
  readonly remoteTransport: RemoteTransportService;
  readonly android?: AndroidCapabilityApi;
  get?(name: string): unknown;
  effect(callback: () => (() => void | Promise<void>) | void, label?: string): () => void;
  inject?(deps: readonly string[], callback: (scope: RemoteHostsPluginContext) => void): void;
  on?(event: string, listener: (payload: unknown) => void): () => void;
}

export interface Config {
  readonly hostsFilePath?: string;
  readonly createSshClient?: SshClientFactory;
}

export function apply(ctx: RemoteHostsPluginContext, config: Config = {}): void {
  let activeAndroid: AndroidCapabilityApi | undefined;
  const store = new HostRegistryStore(
    config.hostsFilePath === undefined ? {} : { filePath: config.hostsFilePath },
  );

  const manager = new RemoteHostsManager({
    store,
    transport: ctx.remoteTransport,
    getAndroid: () => activeAndroid,
    ...(config.createSshClient === undefined ? {} : { createSshClient: config.createSshClient }),
  });

  manager.initializeFromDisk();

  // Register the two built-in transport providers onto `ctx.remoteTransport`.
  ctx.effect(() => {
    const disposeDirect = ctx.remoteTransport.register(
      DIRECT_TRANSPORT_KIND,
      createDirectTransportProvider(),
    );
    const disposeSsh = ctx.remoteTransport.register(
      SSH_TUNNEL_TRANSPORT_KIND,
      createSshTunnelTransportProvider({
        resolvePrivateKey: async (identityRef, signal) => {
          const sshKeys = activeAndroid?.sshKeys;
          if (sshKeys === undefined) {
            throw new RemoteTransportError(
              'OPEN_FAILED',
              `Android Keystore is unavailable for SSH key "${identityRef}"`,
            );
          }
          return sshKeys.readPrivateKey(identityRef, signal);
        },
        onStateChange: (change) => manager.handleTunnelStateChange(change),
        ...(config.createSshClient === undefined ? {} : { createSshClient: config.createSshClient }),
      }),
    );

    return () => {
      disposeDirect();
      disposeSsh();
    };
  }, 'android-remote-hosts: built-in transports');

  // Wire optional `ctx.android` bridge events (host activation from Kotlin switcher + network changes).
  const attachAndroid = (android: AndroidCapabilityApi): (() => void) => {
    activeAndroid = android;
    void manager.syncFromShell().catch(() => undefined);

    const unsubs: (() => void)[] = [];
    if (android.hosts !== undefined) {
      unsubs.push(
        android.hosts.onActivateRequest((event: AndroidHostActivateEvent) => {
          void manager.handleShellActivateRequest(event.hostId);
        }),
      );
      unsubs.push(
        android.hosts.onNetworkChanged((event: AndroidNetworkChangedEvent) => {
          void manager.handleNetworkChanged(event.online);
        }),
      );
    }

    return () => {
      for (const unsub of unsubs) unsub();
      if (activeAndroid === android) activeAndroid = undefined;
    };
  };

  if (typeof ctx.inject === 'function') {
    // Cordis forbids reading an un-injected service property directly on `ctx`;
    // subscribe lazily through `ctx.inject(['android'], ...)` so the plugin works
    // both with and without the Android capability bridge.
    ctx.inject(['android'], (scope) => {
      const android = scope.android;
      if (android === undefined) return;
      scope.effect(() => attachAndroid(android), 'android-remote-hosts: android bridge');
    });
  } else {
    const initial = typeof ctx.get === 'function'
      ? (ctx.get('android') as AndroidCapabilityApi | undefined)
      : ctx.android;
    if (initial !== undefined) {
      ctx.effect(() => attachAndroid(initial), 'android-remote-hosts: android bridge');
    }
  }

  // Also observe context-level events as a fallback for custom test harnesses.
  if (typeof ctx.on === 'function') {
    const on = ctx.on.bind(ctx);
    ctx.effect(() => {
      const offActivate = on(ANDROID_HOST_ACTIVATE_EVENT, (payload) => {
        const record = payload as { hostId?: unknown };
        if (typeof record.hostId === 'string' && record.hostId.length > 0) {
          void manager.handleShellActivateRequest(record.hostId);
        }
      });
      const offNet = on(ANDROID_NETWORK_CHANGED_EVENT, (payload) => {
        const record = payload as { online?: unknown };
        if (typeof record.online === 'boolean') {
          void manager.handleNetworkChanged(record.online);
        }
      });
      return () => {
        offActivate();
        offNet();
      };
    }, 'android-remote-hosts: android events');
  }

  // Register authenticated HTTP endpoints consumed by `src/client.js`.
  const routes: readonly {
    readonly method: 'GET' | 'POST';
    readonly path: string;
    readonly run: (body: Record<string, unknown>) => Promise<unknown>;
  }[] = [
    {
      method: 'GET',
      path: '/remote-hosts/state',
      run: async () => manager.getState(),
    },
    {
      method: 'POST',
      path: '/remote-hosts/scan-qr',
      run: async (body) => {
        const prompt = typeof body['prompt'] === 'string' ? body['prompt'] : undefined;
        return manager.scanQrAndConnect(prompt === undefined ? {} : { prompt });
      },
    },
    {
      method: 'POST',
      path: '/remote-hosts/add',
      run: async (body) => {
        const transportType = typeof body['transportType'] === 'string' ? body['transportType'] : 'direct';
        if (transportType === 'ssh-tunnel') {
          return manager.addSshTunnelHost({
            ...(typeof body['name'] === 'string' ? { name: body['name'] } : {}),
            sshHost: String(body['sshHost'] ?? ''),
            ...(typeof body['sshPort'] === 'number' ? { sshPort: body['sshPort'] } : {}),
            sshUser: String(body['sshUser'] ?? ''),
            ...(typeof body['remotePort'] === 'number' ? { remotePort: body['remotePort'] } : {}),
            ...(typeof body['localPort'] === 'number' ? { localPort: body['localPort'] } : {}),
            ...(typeof body['identityRef'] === 'string' ? { identityRef: body['identityRef'] } : {}),
            ...(typeof body['importPrivateKeyPem'] === 'string'
              ? { importPrivateKeyPem: body['importPrivateKeyPem'] }
              : {}),
            ...(typeof body['importKeyLabel'] === 'string' ? { importKeyLabel: body['importKeyLabel'] } : {}),
            ...(typeof body['passphrase'] === 'string' ? { passphrase: body['passphrase'] } : {}),
            ...(typeof body['password'] === 'string' ? { password: body['password'] } : {}),
            ...(typeof body['switchImmediately'] === 'boolean'
              ? { switchImmediately: body['switchImmediately'] }
              : {}),
          });
        }
        return manager.addDirectHost({
          rawUrl: String(body['rawUrl'] ?? body['url'] ?? ''),
          ...(typeof body['name'] === 'string' ? { name: body['name'] } : {}),
          ...(typeof body['switchImmediately'] === 'boolean'
            ? { switchImmediately: body['switchImmediately'] }
            : {}),
        });
      },
    },
    {
      method: 'POST',
      path: '/remote-hosts/remove',
      run: async (body) => manager.removeHost(String(body['hostId'] ?? '')),
    },
    {
      method: 'POST',
      path: '/remote-hosts/switch',
      run: async (body) => {
        const secrets: Record<string, unknown> = {};
        if (typeof body['password'] === 'string' && body['password'].length > 0) {
          secrets['password'] = body['password'];
        }
        if (typeof body['passphrase'] === 'string' && body['passphrase'].length > 0) {
          secrets['passphrase'] = body['passphrase'];
        }
        return manager.switchHost(
          String(body['hostId'] ?? ''),
          undefined,
          Object.keys(secrets).length > 0 ? secrets : undefined,
        );
      },
    },
    {
      method: 'POST',
      path: '/remote-hosts/reconnect',
      run: async (body) => manager.reconnectHost(String(body['hostId'] ?? '')),
    },
    {
      method: 'POST',
      path: '/remote-hosts/test-ssh',
      run: async (body) => manager.testSsh({
        sshHost: String(body['sshHost'] ?? ''),
        sshPort: typeof body['sshPort'] === 'number' ? body['sshPort'] : 22,
        sshUser: String(body['sshUser'] ?? ''),
        remotePort: typeof body['remotePort'] === 'number' ? body['remotePort'] : 3080,
        ...(typeof body['identityRef'] === 'string' ? { identityRef: body['identityRef'] } : {}),
        ...(typeof body['privateKeyPem'] === 'string' ? { privateKeyPem: body['privateKeyPem'] } : {}),
        ...(typeof body['passphrase'] === 'string' ? { passphrase: body['passphrase'] } : {}),
        ...(typeof body['password'] === 'string' ? { password: body['password'] } : {}),
      }),
    },
    {
      method: 'GET',
      path: '/remote-hosts/ssh-keys',
      run: async () => {
        const sshKeys = activeAndroid?.sshKeys;
        return { keys: sshKeys === undefined ? [] : await sshKeys.list() };
      },
    },
    {
      method: 'POST',
      path: '/remote-hosts/ssh-keys/import',
      run: async (body) => {
        const sshKeys = activeAndroid?.sshKeys;
        if (sshKeys === undefined) {
          throw new RemoteTransportError('OPEN_FAILED', 'Android Keystore SSH key storage is unavailable');
        }
        const key = await sshKeys.importKey({
          ...(typeof body['identityRef'] === 'string' ? { identityRef: body['identityRef'] } : {}),
          label: String(body['label'] ?? 'SSH Key'),
          privateKeyPem: String(body['privateKeyPem'] ?? ''),
        });
        return { key };
      },
    },
    {
      method: 'POST',
      path: '/remote-hosts/ssh-keys/delete',
      run: async (body) => {
        const sshKeys = activeAndroid?.sshKeys;
        if (sshKeys === undefined) {
          throw new RemoteTransportError('OPEN_FAILED', 'Android Keystore SSH key storage is unavailable');
        }
        const deleted = await sshKeys.deleteKey(String(body['identityRef'] ?? ''));
        return { deleted };
      },
    },
    {
      method: 'POST',
      path: '/remote-hosts/profile-mode',
      run: async (body) => {
        const mode = body['profileMode'];
        if (mode !== 'android' && mode !== 'android-client') {
          throw new RemoteTransportError('INVALID_ENDPOINT', 'profileMode must be "android" or "android-client"');
        }
        return manager.setProfileMode(mode as AndroidProfileMode);
      },
    },
  ];

  for (const route of routes) {
    ctx.effect(() => ctx.webServer.register({
      kind: 'exact',
      path: route.path,
      auth: 'required',
      handler: async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
        if ((req.method ?? 'GET') !== route.method) {
          res.statusCode = 405;
          res.setHeader('allow', route.method);
          res.end();
          return;
        }
        try {
          const body = route.method === 'POST' ? await readJsonBody(req) : {};
          const payload = await route.run(body);
          sendJson(res, 200, { ok: true, ...(isPlainObject(payload) ? payload : { data: payload }) });
        } catch (error) {
          const status = error instanceof RemoteTransportError && error.code === 'INVALID_ENDPOINT' ? 400 : 200;
          const record = error as { code?: unknown; message?: unknown };
          sendJson(res, status, {
            ok: false,
            code: typeof record.code === 'string' ? record.code : 'REMOTE_HOST_ERROR',
            message: typeof record.message === 'string' ? record.message : String(error),
          });
        }
      },
    }), `android-remote-hosts: route ${route.path}`);
  }
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(JSON.stringify(value));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    total += buffer.length;
    if (total > MAX_JSON_BODY_BYTES) {
      throw new RemoteTransportError('INVALID_ENDPOINT', 'request body exceeds maximum allowed size');
    }
    chunks.push(buffer);
  }
  if (chunks.length === 0) return {};
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (text.length === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new RemoteTransportError('INVALID_ENDPOINT', 'request body is not valid JSON');
  }
  if (!isPlainObject(parsed)) {
    throw new RemoteTransportError('INVALID_ENDPOINT', 'request body must be a JSON object');
  }
  return parsed;
}
