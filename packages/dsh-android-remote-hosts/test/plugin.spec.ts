import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { RemoteTransportRegistry } from '@dsh-instant/dsh-remote-transport';

import {
  DIRECT_TRANSPORT_KIND,
  SSH_TUNNEL_TRANSPORT_KIND,
  apply,
  type RemoteHostsPluginContext,
  type RemoteHostsWebServer,
} from '../src/index.js';

describe('dsh-android-remote-hosts Cordis plugin', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('registers direct + ssh-tunnel transports and authenticated routes, and cleans up on unload', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-remote-plugin-'));
    tempDirs.push(dir);

    const registeredRoutes = new Map<string, { auth: string }>();
    const cleanups: (() => void | Promise<void>)[] = [];
    const transport = new RemoteTransportRegistry();

    const webServer: RemoteHostsWebServer = {
      register(route) {
        registeredRoutes.set(route.path, { auth: route.auth });
        return () => {
          registeredRoutes.delete(route.path);
        };
      },
    };

    const proxyLikeCtx = {
      webServer,
      remoteTransport: transport,
      get android(): never {
        throw new Error('cannot get property "android" without inject');
      },
      inject(_deps: readonly string[], _cb: (scope: RemoteHostsPluginContext) => void) {
        // Simulates Cordis lazy optional injection.
      },
      effect(cb: () => (() => void | Promise<void>) | void) {
        const dispose = cb();
        if (typeof dispose === 'function') cleanups.push(dispose);
        return () => undefined;
      },
    };

    apply(proxyLikeCtx, { hostsFilePath: join(dir, 'hosts.json') });

    expect(transport.has(DIRECT_TRANSPORT_KIND)).toBe(true);
    expect(transport.has(SSH_TUNNEL_TRANSPORT_KIND)).toBe(true);
    expect(registeredRoutes.has('/remote-hosts/state')).toBe(true);
    expect(registeredRoutes.has('/remote-hosts/scan-qr')).toBe(true);
    expect(registeredRoutes.has('/remote-hosts/add')).toBe(true);
    expect(registeredRoutes.has('/remote-hosts/switch')).toBe(true);
    expect(registeredRoutes.has('/remote-hosts/reconnect')).toBe(true);
    expect(registeredRoutes.has('/remote-hosts/test-ssh')).toBe(true);
    expect(registeredRoutes.has('/remote-hosts/profile-mode')).toBe(true);

    // Every route must enforce host authentication (`auth: 'required'`).
    for (const [, route] of registeredRoutes) {
      expect(route.auth).toBe('required');
    }

    // Disposing effects removes both built-in transports and all routes cleanly.
    for (const cleanup of cleanups) void cleanup();
    expect(transport.has(DIRECT_TRANSPORT_KIND)).toBe(false);
    expect(transport.has(SSH_TUNNEL_TRANSPORT_KIND)).toBe(false);
    expect(registeredRoutes.size).toBe(0);
  });
});
