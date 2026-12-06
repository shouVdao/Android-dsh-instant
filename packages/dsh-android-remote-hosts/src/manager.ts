/**
 * Host lifecycle coordinator backing `@dsh-instant/dsh-android-remote-hosts`.
 *
 * Bridges the persisted metadata registry (`hosts.json`), `ctx.remoteTransport`
 * providers (`direct`, `ssh-tunnel`, plus any third-party transport plugins),
 * and the Kotlin shell (`ctx.android.hosts`, `ctx.android.camera`,
 * `ctx.android.sshKeys`).
 *
 * Security invariants:
 * - Sensitive QR fragments (`?login=qr#<256bit>`), `?token=…` parameters,
 *   cookies, SSH private keys, passphrases, and passwords NEVER enter
 *   `hosts.json` or any log output.
 * - One-shot login URLs live only in memory for the single `hosts.switchTo()`
 *   handoff to the WebView.
 *
 * @module @dsh-instant/dsh-android-remote-hosts
 */

import type {
  CustomHostEntry,
  DirectHostEntry,
  HostEntry,
  LocalHostEntry,
  SshTunnelHostEntry,
} from '@dsh-instant/android-protocol';
import type {
  AndroidCapabilityApi,
  AndroidProfileMode,
  AndroidSshKeyInfo,
} from '@dsh-instant/dsh-android';
import {
  RemoteTransportError,
  type RemoteHostTransportConfig,
  type RemoteTransportService,
} from '@dsh-instant/dsh-remote-transport';

import { HostRegistryStore } from './registry.js';
import {
  SSH_TUNNEL_TRANSPORT_KIND,
  parseSshTransportConfig,
  testSshTunnelConnectivity,
  type SshClientFactory,
  type SshConnectivityTestParams,
  type SshConnectivityTestResult,
  type SshTunnelState,
  type SshTunnelStateChange,
} from './transports/ssh-tunnel.js';
import { parseQrLoginUrl, parseRemoteHostUrl, seedHostId } from './url.js';

export interface ActiveHostTunnelStatus {
  readonly hostId: string;
  readonly state: SshTunnelState;
  readonly loopbackIp?: string;
  readonly origin?: string;
  readonly message?: string;
}

export interface RemoteHostsStatePayload {
  readonly hosts: readonly HostEntry[];
  readonly selectedHostId: string | null;
  readonly profileMode: AndroidProfileMode;
  readonly transportKinds: readonly string[];
  readonly activeSessions: readonly {
    readonly hostId: string;
    readonly kind: string;
    readonly origin: string;
    readonly loopbackIp?: string;
    readonly state: SshTunnelState;
    readonly message?: string;
  }[];
  readonly sshKeys: readonly AndroidSshKeyInfo[];
  readonly androidBridgeAvailable: boolean;
}

export interface AddDirectHostInput {
  readonly rawUrl: string;
  readonly name?: string;
  readonly switchImmediately?: boolean;
}

export interface AddSshTunnelHostInput {
  readonly name?: string;
  readonly sshHost: string;
  readonly sshPort?: number;
  readonly sshUser: string;
  readonly remotePort?: number;
  readonly localPort?: number;
  readonly identityRef?: string;
  /** Optional PEM to import into Android Keystore before saving (never written to hosts.json). */
  readonly importPrivateKeyPem?: string;
  readonly importKeyLabel?: string;
  /** Ephemeral in-memory credentials for initial open only (never persisted). */
  readonly passphrase?: string;
  readonly password?: string;
  readonly switchImmediately?: boolean;
}

export interface SwitchHostResult {
  readonly ok: boolean;
  readonly hostId: string;
  readonly origin?: string;
  readonly loopbackIp?: string;
  readonly switched: boolean;
}

export interface ScanQrResult {
  readonly host: DirectHostEntry;
  readonly mode: 'qr' | 'token' | 'direct';
  readonly switched: boolean;
}

export interface RemoteHostsManagerOptions {
  readonly store: HostRegistryStore;
  readonly transport: RemoteTransportService;
  readonly getAndroid: () => AndroidCapabilityApi | undefined;
  readonly createSshClient?: SshClientFactory;
}

export class RemoteHostsManager {
  readonly #store: HostRegistryStore;
  readonly #transport: RemoteTransportService;
  readonly #getAndroid: () => AndroidCapabilityApi | undefined;
  readonly #createSshClient: SshClientFactory | undefined;
  readonly #tunnelStates = new Map<string, ActiveHostTunnelStatus>();
  readonly #ephemeralSecrets = new Map<string, { password?: string; passphrase?: string }>();
  #selectedHostId: string | null = null;
  #profileMode: AndroidProfileMode = 'android';

  constructor(options: RemoteHostsManagerOptions) {
    this.#store = options.store;
    this.#transport = options.transport;
    this.#getAndroid = options.getAndroid;
    this.#createSshClient = options.createSshClient;
  }

  /** Load persisted registry from disk and reserve all existing tunnel loopback IPs. */
  initializeFromDisk(): void {
    const loaded = this.#store.load();
    this.#reserveExistingLoopbacks(loaded.hosts);
  }

  /** Pull the Kotlin shell's metadata mirror so shell-side additions stay in sync. */
  async syncFromShell(signal?: AbortSignal): Promise<void> {
    const hostsApi = this.#getAndroid()?.hosts;
    if (hostsApi === undefined) return;
    try {
      const snapshot = await hostsApi.list(signal);
      this.#profileMode = snapshot.profileMode;
      this.#selectedHostId = snapshot.selectedHostId;
      if (snapshot.registryJson.trim().length > 0) {
        const adopted = this.#store.adoptJson(snapshot.registryJson);
        this.#reserveExistingLoopbacks(adopted.hosts);
      }
    } catch {
      // Shell bridge may not be attached yet; local disk state remains usable.
    }
  }

  /** Push the current metadata-only registry JSON to the Kotlin shell. */
  async syncToShell(signal?: AbortSignal): Promise<void> {
    const hostsApi = this.#getAndroid()?.hosts;
    if (hostsApi === undefined) return;
    await hostsApi.sync(
      {
        registryJson: this.#store.renderJson(),
        selectedHostId: this.#selectedHostId,
      },
      signal,
    );
  }

  /** Receive tunnel state transitions from the `ssh-tunnel` provider and mirror them to Kotlin. */
  handleTunnelStateChange(change: SshTunnelStateChange): void {
    this.#tunnelStates.set(change.hostId, {
      hostId: change.hostId,
      state: change.state,
      loopbackIp: change.loopbackIp,
      ...(change.origin === undefined ? {} : { origin: change.origin }),
      ...(change.message === undefined ? {} : { message: change.message }),
    });
    const hostsApi = this.#getAndroid()?.hosts;
    if (hostsApi !== undefined) {
      void hostsApi.notifyTunnelState({
        hostId: change.hostId,
        state: change.state,
        loopbackIp: change.loopbackIp,
        ...(change.origin === undefined ? {} : { origin: change.origin }),
        ...(change.message === undefined ? {} : { message: change.message }),
      }).catch(() => undefined);
    }
  }

  /**
   * Handle Android network change (Wi-Fi/5G switch): reconnect every active
   * stateful tunnel while preserving each host's `127.0.1.x:<port>` origin.
   */
  async handleNetworkChanged(online: boolean): Promise<void> {
    if (!online) return;
    const sessions = this.#transport.listSessions();
    await Promise.allSettled(
      sessions.map(async (session) => {
        if (session.reconnect !== undefined) {
          await session.reconnect();
        }
      }),
    );
  }

  /** Handle a Kotlin shell request to activate a host (e.g. tapping an SSH tunnel in the native switcher). */
  async handleShellActivateRequest(hostId: string): Promise<void> {
    try {
      await this.switchHost(hostId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const existing = this.#store.getById(hostId);
      const loopbackIp = existing !== undefined && 'loopbackIp' in existing ? existing.loopbackIp : undefined;
      const hostsApi = this.#getAndroid()?.hosts;
      if (hostsApi !== undefined) {
        await hostsApi.notifyTunnelState({
          hostId,
          state: 'error',
          ...(loopbackIp === undefined ? {} : { loopbackIp }),
          message: message.slice(0, 200),
        }).catch(() => undefined);
      }
    }
  }

  /** Return full sanitized UI state (never includes secrets, tokens, cookies, or private keys). */
  async getState(signal?: AbortSignal): Promise<RemoteHostsStatePayload> {
    await this.syncFromShell(signal);
    const android = this.#getAndroid();
    let sshKeys: readonly AndroidSshKeyInfo[] = [];
    if (android?.sshKeys !== undefined) {
      try {
        sshKeys = await android.sshKeys.list(signal);
      } catch {
        sshKeys = [];
      }
    }

    const sessions = this.#transport.listSessions().map((session) => {
      const status = this.#tunnelStates.get(session.hostId);
      return {
        hostId: session.hostId,
        kind: session.kind,
        origin: session.origin,
        ...(session.loopbackIp === undefined ? {} : { loopbackIp: session.loopbackIp }),
        state: status?.state ?? 'connected',
        ...(status?.message === undefined ? {} : { message: status.message }),
      };
    });

    return {
      hosts: this.#store.list(),
      selectedHostId: this.#selectedHostId,
      profileMode: this.#profileMode,
      transportKinds: this.#transport.kinds(),
      activeSessions: sessions,
      sshKeys,
      androidBridgeAvailable: android !== undefined,
    };
  }

  /**
   * Scan an upstream QR login code (`?login=qr#<256bit>`), strip the secret
   * fragment before saving the clean origin, and immediately hand the one-shot
   * URL in memory to the Kotlin WebView shell.
   */
  async scanQrAndConnect(options: { readonly prompt?: string } = {}, signal?: AbortSignal): Promise<ScanQrResult> {
    const android = this.#getAndroid();
    if (android === undefined) {
      throw new RemoteTransportError('OPEN_FAILED', 'Android camera capability is not available');
    }
    const scan = await android.camera.scanQr(
      { prompt: options.prompt ?? '扫描电脑端 dsh web 二维码', formats: ['qr'] },
      signal,
    );
    return this.connectFromQrPayload(scan.text, signal);
  }

  /**
   * Process a decoded QR string without ever persisting or logging its fragment.
   * Split out so unit tests can exercise the exact QR-stripping & handoff path.
   */
  async connectFromQrPayload(rawQrText: string, signal?: AbortSignal): Promise<ScanQrResult> {
    const parsed = parseQrLoginUrl(rawQrText);
    if (!parsed.ok) {
      throw new RemoteTransportError('INVALID_ENDPOINT', parsed.reason);
    }

    const entry = this.#upsertDirectHost(parsed.origin, parsed.suggestedName);
    this.#selectedHostId = entry.id;
    await this.syncToShell(signal).catch(() => undefined);

    const switched = await this.#openAndSwitch(
      entry,
      parsed.oneShotNavigationUrl === undefined
        ? undefined
        : { oneShotNavigationUrl: parsed.oneShotNavigationUrl },
      signal,
    );

    return { host: entry, mode: parsed.mode, switched };
  }

  /** Add a `direct` host (manual URL, pasted token link, or pairing clean URL). */
  async addDirectHost(input: AddDirectHostInput, signal?: AbortSignal): Promise<{
    readonly host: DirectHostEntry;
    readonly mode: 'direct' | 'token' | 'qr';
    readonly switched: boolean;
  }> {
    const parsed = parseRemoteHostUrl(input.rawUrl);
    if (!parsed.ok) {
      throw new RemoteTransportError('INVALID_ENDPOINT', parsed.reason);
    }

    const label = input.name?.trim().slice(0, 64) || parsed.suggestedName;
    const entry = this.#upsertDirectHost(parsed.origin, label);
    if (input.switchImmediately !== false) {
      this.#selectedHostId = entry.id;
    }
    await this.syncToShell(signal).catch(() => undefined);

    let switched = false;
    if (input.switchImmediately !== false) {
      switched = await this.#openAndSwitch(
        entry,
        parsed.oneShotNavigationUrl === undefined
          ? undefined
          : { oneShotNavigationUrl: parsed.oneShotNavigationUrl },
        signal,
      );
    }

    return { host: entry, mode: parsed.mode, switched };
  }

  /** Add an `ssh-tunnel` host, assigning a dedicated `127.0.1.x` loopback IP. */
  async addSshTunnelHost(input: AddSshTunnelHostInput, signal?: AbortSignal): Promise<{
    readonly host: SshTunnelHostEntry;
    readonly origin?: string;
    readonly switched: boolean;
  }> {
    let identityRef = input.identityRef?.trim() || undefined;
    if (typeof input.importPrivateKeyPem === 'string' && input.importPrivateKeyPem.trim().length > 0) {
      const sshKeys = this.#getAndroid()?.sshKeys;
      if (sshKeys === undefined) {
        throw new RemoteTransportError('OPEN_FAILED', 'Android Keystore SSH key storage is unavailable');
      }
      const imported = await sshKeys.importKey(
        {
          ...(identityRef === undefined ? {} : { identityRef }),
          label: input.importKeyLabel?.trim() || `${input.sshUser}@${input.sshHost}`,
          privateKeyPem: input.importPrivateKeyPem,
        },
        signal,
      );
      identityRef = imported.identityRef;
    }

    const transportConfig = parseSshTransportConfig({
      sshHost: input.sshHost,
      sshPort: input.sshPort ?? 22,
      sshUser: input.sshUser,
      remotePort: input.remotePort ?? 3080,
      ...(identityRef === undefined ? {} : { identityRef }),
      ...(input.localPort === undefined ? {} : { localPort: input.localPort }),
    });

    const existingIds = new Set(this.#store.list().map((host) => host.id));
    const hostId = seedHostId(`ssh-${transportConfig.sshHost}-${String(transportConfig.remotePort)}`, existingIds);
    const loopbackIp = this.#transport.allocateLoopbackIp(hostId);
    const label = input.name?.trim().slice(0, 64)
      || `${transportConfig.sshUser}@${transportConfig.sshHost}:${String(transportConfig.remotePort)}`;

    const entry: SshTunnelHostEntry = {
      id: hostId,
      name: label,
      kind: 'remote',
      transportType: SSH_TUNNEL_TRANSPORT_KIND,
      loopbackIp,
      remoteOrigin: `http://127.0.0.1:${String(transportConfig.remotePort)}`,
      lastUsedAt: new Date().toISOString(),
      transport: transportConfig,
    };

    if (input.password !== undefined || input.passphrase !== undefined) {
      this.#ephemeralSecrets.set(hostId, {
        ...(input.password === undefined ? {} : { password: input.password }),
        ...(input.passphrase === undefined ? {} : { passphrase: input.passphrase }),
      });
    }

    this.#store.upsert(entry);
    await this.syncToShell(signal).catch(() => undefined);

    let origin: string | undefined;
    let switched = false;
    if (input.switchImmediately !== false) {
      const result = await this.switchHost(hostId, signal);
      origin = result.origin;
      switched = result.switched;
    }

    return { host: entry, ...(origin === undefined ? {} : { origin }), switched };
  }

  /** Remove a host, closing any open tunnel and releasing its `127.0.1.x` IP. */
  async removeHost(hostId: string, signal?: AbortSignal): Promise<{ readonly removed: boolean }> {
    await this.#transport.close(hostId);
    this.#transport.releaseLoopbackIp(hostId);
    this.#tunnelStates.delete(hostId);
    this.#ephemeralSecrets.delete(hostId);
    const { removed } = this.#store.remove(hostId);
    if (this.#selectedHostId === hostId) {
      this.#selectedHostId = null;
    }
    if (removed) {
      await this.syncToShell(signal).catch(() => undefined);
    }
    return { removed };
  }

  /** Switch the Android shell WebView to `'local'` or a configured remote host. */
  async switchHost(
    hostId: string,
    signal?: AbortSignal,
    ephemeralSecrets?: Readonly<Record<string, unknown>>,
  ): Promise<SwitchHostResult> {
    if (hostId === 'local' || hostId === 'local-engine') {
      this.#selectedHostId = null;
      const hostsApi = this.#getAndroid()?.hosts;
      if (hostsApi !== undefined) {
        const result = await hostsApi.switchTo({ hostId: 'local' }, signal);
        return { ok: true, hostId: 'local', switched: result.switched };
      }
      return { ok: true, hostId: 'local', switched: false };
    }

    const host = this.#store.getById(hostId);
    if (host === undefined) {
      throw new RemoteTransportError('INVALID_ENDPOINT', `host "${hostId}" was not found`);
    }

    const mergedSecrets = {
      ...this.#ephemeralSecrets.get(hostId),
      ...ephemeralSecrets,
    };

    // Reuse an already-open tunnel session if present so cookies/localStorage stay bound.
    const existingSession = this.#transport.getSession(hostId);
    if (existingSession !== undefined && host.transportType !== 'direct') {
      this.#selectedHostId = hostId;
      this.#store.touchLastUsed(hostId);
      await this.syncToShell(signal).catch(() => undefined);
      const switched = await this.#notifyShellSwitch(host, existingSession.url, existingSession.origin, existingSession.loopbackIp, signal);
      return {
        ok: true,
        hostId,
        origin: existingSession.origin,
        ...(existingSession.loopbackIp === undefined ? {} : { loopbackIp: existingSession.loopbackIp }),
        switched,
      };
    }

    const switched = await this.#openAndSwitch(host, mergedSecrets, signal);
    const session = this.#transport.getSession(hostId);
    const origin = session?.origin ?? ('origin' in host ? host.origin : undefined);
    const loopbackIp = session?.loopbackIp ?? ('loopbackIp' in host ? host.loopbackIp : undefined);

    return {
      ok: true,
      hostId,
      ...(origin === undefined ? {} : { origin }),
      ...(loopbackIp === undefined ? {} : { loopbackIp }),
      switched,
    };
  }

  /** Reconnect an active tunnel host (keeping the exact same `127.0.1.x:<port>`). */
  async reconnectHost(hostId: string, signal?: AbortSignal): Promise<{ readonly ok: boolean; readonly origin: string }> {
    const existing = this.#transport.getSession(hostId);
    if (existing !== undefined && existing.reconnect !== undefined) {
      await existing.reconnect(signal);
      return { ok: true, origin: existing.origin };
    }
    const result = await this.switchHost(hostId, signal);
    return { ok: result.ok, origin: result.origin ?? '' };
  }

  /** Run a one-shot SSH connectivity test without persisting any host or credential. */
  async testSsh(params: SshConnectivityTestParams, signal?: AbortSignal): Promise<SshConnectivityTestResult> {
    const sshKeys = this.#getAndroid()?.sshKeys;
    return testSshTunnelConnectivity(
      params,
      {
        ...(sshKeys === undefined
          ? {}
          : { resolvePrivateKey: (ref, s) => sshKeys.readPrivateKey(ref, s) }),
        ...(this.#createSshClient === undefined ? {} : { createSshClient: this.#createSshClient }),
      },
      signal,
    );
  }

  /** Switch the local host profile between full `android` and lean `android-client`. */
  async setProfileMode(profileMode: AndroidProfileMode, signal?: AbortSignal): Promise<{ readonly profileMode: AndroidProfileMode }> {
    const hostsApi = this.#getAndroid()?.hosts;
    if (hostsApi === undefined) {
      this.#profileMode = profileMode;
      return { profileMode };
    }
    const result = await hostsApi.setProfileMode(profileMode, signal);
    this.#profileMode = result.profileMode;
    return result;
  }

  #upsertDirectHost(origin: string, name: string): DirectHostEntry {
    const existing = this.#store.list().find(
      (host): host is DirectHostEntry => host.transportType === 'direct' && host.origin === origin,
    );
    const now = new Date().toISOString();
    if (existing !== undefined) {
      const updated: DirectHostEntry = { ...existing, lastUsedAt: now };
      this.#store.upsert(updated);
      return updated;
    }

    const existingIds = new Set(this.#store.list().map((host) => host.id));
    const entry: DirectHostEntry = {
      id: seedHostId(origin, existingIds),
      name: name.trim().slice(0, 64) || origin.replace(/^https?:\/\//i, '').slice(0, 64),
      kind: 'remote',
      transportType: 'direct',
      origin,
      lastUsedAt: now,
    };
    this.#store.upsert(entry);
    return entry;
  }

  async #openAndSwitch(
    host: HostEntry,
    runtimeSecrets?: Readonly<Record<string, unknown>>,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const config = hostEntryToTransportConfig(host, runtimeSecrets);
    const session = await this.#transport.open(config, signal);

    // Remember the stable localPort for ssh-tunnel hosts so subsequent restarts
    // preserve the exact `127.0.1.x:<port>` origin and WebView Cookie jar.
    if (isSshTunnelHost(host)) {
      const boundPort = Number(new URL(session.origin).port);
      if (Number.isInteger(boundPort) && boundPort >= 1024 && host.transport.localPort !== boundPort) {
        const updated: SshTunnelHostEntry = {
          ...host,
          lastUsedAt: new Date().toISOString(),
          transport: { ...host.transport, localPort: boundPort },
        };
        this.#store.upsert(updated);
      } else {
        this.#store.touchLastUsed(host.id);
      }
    } else {
      this.#store.touchLastUsed(host.id);
    }

    this.#selectedHostId = host.id;
    await this.syncToShell(signal).catch(() => undefined);
    return this.#notifyShellSwitch(host, session.url, session.origin, session.loopbackIp, signal);
  }

  async #notifyShellSwitch(
    host: HostEntry,
    url: string,
    origin: string,
    loopbackIp: string | undefined,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const hostsApi = this.#getAndroid()?.hosts;
    if (hostsApi === undefined) return false;
    const res = await hostsApi.switchTo(
      {
        hostId: host.id,
        origin,
        url,
        transportType: host.transportType,
        ...(loopbackIp === undefined ? {} : { loopbackIp }),
      },
      signal,
    );
    return res.switched;
  }

  #reserveExistingLoopbacks(hosts: readonly HostEntry[]): void {
    for (const host of hosts) {
      if ('loopbackIp' in host && typeof host.loopbackIp === 'string') {
        try {
          this.#transport.reserveLoopbackIp(host.id, host.loopbackIp);
        } catch {
          // Ignore invalid legacy entries; allocator will re-assign if opened.
        }
      }
    }
  }
}

function isDirectHost(host: HostEntry): host is DirectHostEntry {
  return host.transportType === 'direct' && 'origin' in host && typeof host.origin === 'string';
}

function isSshTunnelHost(host: HostEntry): host is SshTunnelHostEntry {
  return host.transportType === 'ssh-tunnel' && 'remoteOrigin' in host && 'loopbackIp' in host;
}

function isLocalHost(host: HostEntry): host is LocalHostEntry {
  return host.kind === 'local' && host.transportType === 'local';
}

function hostEntryToTransportConfig(
  host: HostEntry,
  runtimeSecrets?: Readonly<Record<string, unknown>>,
): RemoteHostTransportConfig {
  const base = {
    id: host.id,
    name: host.name,
    transportType: host.transportType,
    ...(runtimeSecrets === undefined ? {} : { runtimeSecrets }),
  };

  if (isDirectHost(host)) {
    return { ...base, origin: host.origin };
  }
  if (isSshTunnelHost(host)) {
    return {
      ...base,
      loopbackIp: host.loopbackIp,
      remoteOrigin: host.remoteOrigin,
      transport: host.transport as unknown as Readonly<Record<string, unknown>>,
    };
  }
  if (isLocalHost(host)) {
    return {
      ...base,
      ...(host.origin === undefined ? {} : { origin: host.origin }),
    };
  }
  const custom = host as CustomHostEntry;
  return {
    ...base,
    ...(custom.origin === undefined ? {} : { origin: custom.origin }),
    ...(custom.loopbackIp === undefined ? {} : { loopbackIp: custom.loopbackIp }),
    transport: custom.transport,
  };
}
