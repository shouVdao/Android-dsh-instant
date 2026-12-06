import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex, PassThrough } from 'node:stream';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AndroidCapabilityApi } from '@dsh-instant/dsh-android';
import { RemoteTransportRegistry } from '@dsh-instant/dsh-remote-transport';

import {
  HostRegistryStore,
  RemoteHostsManager,
  SSH_TUNNEL_TRANSPORT_KIND,
  createSshTunnelTransportProvider,
  type SshClientLike,
  type SshTunnelStateChange,
} from '../src/index.js';

/**
 * In-memory fake SSH2 client that answers `forwardOut('127.0.0.1', dstPort)`
 * with a Duplex stream returning the simulated backend's tag, so tests verify
 * full bidirectional forwarding, disconnect cleanup, and reconnect even in
 * sandboxes that disallow outbound TCP sockets.
 */
class FakeSshClient extends EventEmitter implements SshClientLike {
  readonly #knownPorts: ReadonlyMap<number, string>;
  readonly openedStreams: Duplex[] = [];
  destroyed = false;

  constructor(knownPorts: ReadonlyMap<number, string>) {
    super();
    this.#knownPorts = knownPorts;
  }

  connect(): void {
    queueMicrotask(() => {
      if (!this.destroyed) this.emit('ready');
    });
  }

  forwardOut(
    _srcIP: string,
    _srcPort: number,
    _dstIP: string,
    dstPort: number,
    callback: (error: Error | undefined, stream: Duplex) => void,
  ): void {
    const tag = this.#knownPorts.get(dstPort);
    if (tag === undefined) {
      callback(new Error(`ECONNREFUSED ${String(dstPort)}`), undefined as unknown as Duplex);
      return;
    }
    const stream = new PassThrough();
    this.openedStreams.push(stream);
    stream.write(`hello-from-${tag}`);
    callback(undefined, stream);
  }

  end(): void {
    this.destroyed = true;
  }

  destroy(): void {
    this.destroyed = true;
  }

  simulateDrop(): void {
    this.emit('error', new Error('ECONNRESET'));
    this.emit('close');
  }
}

describe('ssh-tunnel transport & isolated 127.0.1.x origins', () => {
  const cleanups: (() => Promise<void> | void)[] = [];

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) {
      await cleanup();
    }
  });

  it('binds two SSH tunnel hosts to distinct 127.0.1.x IPs, forwards streams, reconnects on the same origin, and persists zero secrets', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-remote-hosts-ssh-'));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    const hostsPath = join(dir, 'hosts.json');

    const portTags = new Map<number, string>([
      [3081, 'host-A'],
      [3082, 'host-B'],
    ]);

    const createdClients: FakeSshClient[] = [];
    const sshFactory = (): SshClientLike => {
      const client = new FakeSshClient(portTags);
      createdClients.push(client);
      return client;
    };

    const listeners = new Map<string, (socket: net.Socket) => void>();
    const states: SshTunnelStateChange[] = [];
    const registry = new RemoteTransportRegistry();
    cleanups.push(() => registry.closeAll());

    const privateKeySecret = '-----BEGIN OPENSSH PRIVATE KEY-----\nSUPER_SECRET_KEY_MATERIAL\n-----END OPENSSH PRIVATE KEY-----';

    registry.register(
      SSH_TUNNEL_TRANSPORT_KIND,
      createSshTunnelTransportProvider({
        createSshClient: sshFactory,
        // Keep real OS `net.createServer` listening on `127.0.1.x`, while capturing the
        // connection callback so we can drive bidirectional forwarding even in restricted sandboxes.
        createServer: (onConn) => {
          const server = net.createServer(onConn);
          server.once('listening', () => {
            const addr = server.address();
            if (addr !== null && typeof addr !== 'string') {
              listeners.set(`http://${addr.address}:${String(addr.port)}`, onConn);
            }
          });
          return server;
        },
        resolvePrivateKey: async (ref) => {
          expect(ref).toBe('workstation-key');
          return privateKeySecret;
        },
        onStateChange: (change) => states.push(change),
        reconnectBaseDelayMs: 50,
      }),
    );

    const store = new HostRegistryStore({ filePath: hostsPath });
    const fakeAndroid = {
      hosts: {
        list: vi.fn(async () => ({
          registryJson: store.renderJson(),
          selectedHostId: null,
          profileMode: 'android-client' as const,
        })),
        sync: vi.fn(async () => undefined),
        switchTo: vi.fn(async () => ({ switched: true })),
        notifyTunnelState: vi.fn(async () => undefined),
        setProfileMode: vi.fn(async (profileMode: 'android' | 'android-client') => ({ profileMode })),
        onActivateRequest: vi.fn(() => () => undefined),
        onNetworkChanged: vi.fn(() => () => undefined),
      },
      sshKeys: {
        list: vi.fn(async () => [
          {
            identityRef: 'workstation-key',
            label: 'Workstation',
            fingerprint: 'SHA256:test',
            createdAt: '2026-01-01T00:00:00Z',
          },
        ]),
        importKey: vi.fn(),
        readPrivateKey: vi.fn(async () => privateKeySecret),
        deleteKey: vi.fn(async () => true),
      },
    } as unknown as AndroidCapabilityApi;

    const manager = new RemoteHostsManager({
      store,
      transport: registry,
      getAndroid: () => fakeAndroid,
      createSshClient: sshFactory,
    });

    const hostA = await manager.addSshTunnelHost({
      name: 'Host A',
      sshHost: '192.168.1.50',
      sshPort: 22,
      sshUser: 'alice',
      remotePort: 3081,
      identityRef: 'workstation-key',
    });

    const hostB = await manager.addSshTunnelHost({
      name: 'Host B',
      sshHost: '192.168.1.50',
      sshPort: 22,
      sshUser: 'alice',
      remotePort: 3082,
      identityRef: 'workstation-key',
    });

    // Both hosts bound real OS sockets on distinct 127.0.1.x loopback IPs (never 127.0.0.1).
    expect(hostA.host.loopbackIp).toMatch(/^127\.0\.1\./);
    expect(hostB.host.loopbackIp).toMatch(/^127\.0\.1\./);
    expect(hostA.host.loopbackIp).not.toBe('127.0.0.1');
    expect(hostB.host.loopbackIp).not.toBe('127.0.0.1');
    expect(hostA.host.loopbackIp).not.toBe(hostB.host.loopbackIp);
    expect(hostA.origin).toBeDefined();
    expect(hostB.origin).toBeDefined();

    // Drive forwarded connections through each isolated listener and verify routed responses.
    const readFromListener = async (origin: string): Promise<string> => {
      const handler = listeners.get(origin);
      expect(handler).toBeDefined();
      const fakeSocket = new PassThrough();
      return new Promise<string>((resolve) => {
        fakeSocket.once('data', (chunk: Buffer) => {
          fakeSocket.destroy();
          resolve(chunk.toString('utf8'));
        });
        handler!(fakeSocket as unknown as net.Socket);
      });
    };

    expect(await readFromListener(hostA.origin!)).toBe('hello-from-host-A');
    expect(await readFromListener(hostB.origin!)).toBe('hello-from-host-B');

    // Simulate network drop on hostA and reconnect: origin 127.0.1.x:<port> stays identical!
    const originBeforeDrop = hostA.origin!;
    const activeStreamBeforeDrop = new PassThrough();
    listeners.get(originBeforeDrop)!(activeStreamBeforeDrop as unknown as net.Socket);
    createdClients[0]?.simulateDrop();
    expect(activeStreamBeforeDrop.destroyed).toBe(true); // zero zombie sockets!

    await manager.handleNetworkChanged(true);
    expect(registry.getSession(hostA.host.id)?.origin).toBe(originBeforeDrop);
    expect(await readFromListener(originBeforeDrop)).toBe('hello-from-host-A');

    // Connectivity test reports reachable & unreachable cleanly.
    const goodTest = await manager.testSsh({
      sshHost: '192.168.1.50',
      sshPort: 22,
      sshUser: 'alice',
      remotePort: 3081,
      identityRef: 'workstation-key',
    });
    expect(goodTest.ok).toBe(true);
    expect(goodTest.remotePortReachable).toBe(true);

    const badPortTest = await manager.testSsh({
      sshHost: '192.168.1.50',
      sshPort: 22,
      sshUser: 'alice',
      remotePort: 3999,
      identityRef: 'workstation-key',
    });
    expect(badPortTest.ok).toBe(false);
    expect(badPortTest.sshConnected).toBe(true);
    expect(badPortTest.remotePortReachable).toBe(false);

    // Persisted hosts.json has ONLY metadata + identityRef, NEVER privateKey material!
    const onDisk = readFileSync(hostsPath, 'utf8');
    expect(onDisk).toContain('workstation-key');
    expect(onDisk).not.toContain('SUPER_SECRET_KEY_MATERIAL');
    expect(onDisk).not.toContain('BEGIN OPENSSH PRIVATE KEY');

    expect(states.some((s) => s.hostId === hostA.host.id && s.state === 'connected')).toBe(true);
  });
});
