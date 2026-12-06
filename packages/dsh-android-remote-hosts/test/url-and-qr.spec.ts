import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AndroidCapabilityApi, AndroidHostSwitchRequest } from '@dsh-instant/dsh-android';
import { RemoteTransportRegistry } from '@dsh-instant/dsh-remote-transport';

import {
  DIRECT_TRANSPORT_KIND,
  HostRegistryStore,
  RemoteHostsManager,
  createDirectTransportProvider,
  parseQrLoginUrl,
  parseRemoteHostUrl,
} from '../src/index.js';

describe('URL & QR parsing (credential stripping)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('strips sensitive QR fragment and token query parameters from persisted origin', () => {
    const qrSecret = 'a'.repeat(64);
    const parsedQr = parseQrLoginUrl(`http://192.168.1.42:3080/?login=qr#${qrSecret}`);
    expect(parsedQr.ok).toBe(true);
    if (!parsedQr.ok) return;
    expect(parsedQr.mode).toBe('qr');
    expect(parsedQr.origin).toBe('http://192.168.1.42:3080');
    expect(parsedQr.origin).not.toContain(qrSecret);
    expect(parsedQr.origin).not.toContain('login=qr');
    expect(parsedQr.oneShotNavigationUrl).toBe(`http://192.168.1.42:3080/?login=qr#${qrSecret}`);

    const parsedToken = parseRemoteHostUrl('https://workstation.example.com/?token=tok-secret-999');
    expect(parsedToken.ok).toBe(true);
    if (!parsedToken.ok) return;
    expect(parsedToken.mode).toBe('token');
    expect(parsedToken.origin).toBe('https://workstation.example.com');
    expect(parsedToken.origin).not.toContain('tok-secret-999');
    expect(parsedToken.oneShotNavigationUrl).toBe('https://workstation.example.com/?token=tok-secret-999');
  });

  it('rejects file://, javascript:, userinfo, loopback, and missing QR fragments without echoing input', () => {
    for (const bad of [
      'file:///etc/passwd',
      'javascript:alert(1)',
      'content://evil.provider/secret',
      'http://alice:s3cr3tP4ss@192.168.1.20:3080',
      'http://127.0.0.1:3080',
      'http://localhost:3080',
      'http://127.0.1.5:3080',
      'http://192.168.1.20:3080/?login=qr#tinyfrag',
      'http://192.168.1.20:3080/?login=qr',
    ]) {
      const result = parseRemoteHostUrl(bad);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).not.toContain('s3cr3tP4ss');
        expect(result.reason).not.toContain('tinyfrag');
      }
    }
  });

  it('writes zero fragment/token/cookie secrets to hosts.json after QR login handoff', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-remote-hosts-qr-'));
    tempDirs.push(dir);
    const hostsPath = join(dir, 'hosts.json');

    const registry = new RemoteTransportRegistry();
    registry.register(DIRECT_TRANSPORT_KIND, createDirectTransportProvider());
    const store = new HostRegistryStore({ filePath: hostsPath });

    const syncedPayloads: string[] = [];
    const switchedTargets: AndroidHostSwitchRequest[] = [];
    const qrSecret = 'f9e8d7c6b5a4938271605f4e3d2c1b0a9f8e7d6c5b4a39281716050403020100';

    const fakeAndroid = {
      camera: {
        scanQr: vi.fn(async () => ({
          text: `http://192.168.1.88:3080/?login=qr#${qrSecret}`,
          format: 'qr',
        })),
      },
      hosts: {
        list: vi.fn(async () => ({
          registryJson: '{"schemaVersion":1,"hosts":[]}',
          selectedHostId: null,
          profileMode: 'android' as const,
        })),
        sync: vi.fn(async (req: { registryJson: string }) => {
          syncedPayloads.push(req.registryJson);
        }),
        switchTo: vi.fn(async (target: AndroidHostSwitchRequest) => {
          switchedTargets.push(target);
          return { switched: true };
        }),
        notifyTunnelState: vi.fn(async () => undefined),
        setProfileMode: vi.fn(async (profileMode: 'android' | 'android-client') => ({ profileMode })),
        onActivateRequest: vi.fn(() => () => undefined),
        onNetworkChanged: vi.fn(() => () => undefined),
      },
    } as unknown as AndroidCapabilityApi;

    const manager = new RemoteHostsManager({
      store,
      transport: registry,
      getAndroid: () => fakeAndroid,
    });

    const outcome = await manager.scanQrAndConnect();
    expect(outcome.mode).toBe('qr');
    expect(outcome.switched).toBe(true);
    expect(outcome.host.origin).toBe('http://192.168.1.88:3080');

    // One-shot URL with fragment is handed only in memory to the shell switch call.
    expect(switchedTargets).toHaveLength(1);
    expect(switchedTargets[0]?.origin).toBe('http://192.168.1.88:3080');
    expect(switchedTargets[0]?.url).toBe(`http://192.168.1.88:3080/?login=qr#${qrSecret}`);

    // Persisted `hosts.json` AND synced metadata MUST contain zero secret fragments/tokens/cookies.
    const onDisk = readFileSync(hostsPath, 'utf8');
    expect(onDisk).toContain('http://192.168.1.88:3080');
    expect(onDisk).not.toContain(qrSecret);
    expect(onDisk).not.toContain('login=qr');
    expect(onDisk).not.toContain('token');
    expect(onDisk).not.toContain('cookie');
    for (const payload of syncedPayloads) {
      expect(payload).not.toContain(qrSecret);
      expect(payload).not.toContain('login=qr');
    }
  });
});
