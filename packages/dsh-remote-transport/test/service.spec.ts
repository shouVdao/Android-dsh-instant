import { describe, expect, it, vi } from 'vitest';

import {
  REMOTE_TRANSPORT_SERVICE_NAME,
  RemoteTransportError,
  RemoteTransportRegistry,
  apply,
  type RemoteTransportService,
} from '../src/index.js';

describe('RemoteTransportRegistry (ctx.remoteTransport seam)', () => {
  it('allows a third-party custom transport plugin to register, open, and clean up on unload', async () => {
    const cleanups: (() => void | Promise<void>)[] = [];
    const provided = new Map<string, unknown>();

    apply({
      provide(serviceName, value) {
        provided.set(serviceName, value);
        return () => {
          provided.delete(serviceName);
        };
      },
      effect(cb) {
        const dispose = cb();
        if (typeof dispose === 'function') cleanups.push(dispose);
        return () => undefined;
      },
    });

    const service = provided.get(REMOTE_TRANSPORT_SERVICE_NAME) as RemoteTransportService;
    expect(service).toBeDefined();

    // Simulate a third-party plugin registering a `relay` transport.
    const closeSpy = vi.fn(async () => undefined);
    let receivedLoopbackIp: string | undefined;

    const unregisterRelay = service.register('relay', {
      label: 'Relay tunnel',
      requiresLoopback: true,
      async open(hostConfig) {
        receivedLoopbackIp = hostConfig.loopbackIp;
        const ip = hostConfig.loopbackIp ?? '127.0.1.1';
        return {
          url: `http://${ip}:41000`,
          origin: `http://${ip}:41000`,
          close: closeSpy,
        };
      },
    });

    expect(service.has('relay')).toBe(true);
    expect(service.kinds()).toContain('relay');

    const session = await service.open({
      id: 'relay-laptop',
      name: 'Relay Laptop',
      transportType: 'relay',
      transport: { roomId: 'room-1' },
    });

    expect(receivedLoopbackIp).toMatch(/^127\.0\.1\./);
    expect(receivedLoopbackIp).not.toBe('127.0.0.1');
    expect(session.origin).toBe(`http://${String(receivedLoopbackIp)}:41000`);
    expect(session.loopbackIp).toBe(receivedLoopbackIp);
    expect(service.getSession('relay-laptop')).toBe(session);

    // Unloading the third-party plugin removes the provider and closes its active session.
    unregisterRelay();
    await Promise.resolve();

    expect(service.has('relay')).toBe(false);
    expect(service.getSession('relay-laptop')).toBeUndefined();
    expect(closeSpy).toHaveBeenCalledTimes(1);

    // Opening with the unloaded kind now rejects cleanly.
    await expect(
      service.open({ id: 'relay-laptop', name: 'Relay Laptop', transportType: 'relay' }),
    ).rejects.toMatchObject({ code: 'UNKNOWN_TRANSPORT' });

    // Unloading the core seam plugin removes the service cleanly.
    for (const cleanup of cleanups) await cleanup();
    expect(provided.has(REMOTE_TRANSPORT_SERVICE_NAME)).toBe(false);
  });

  it('rejects providers that try to bind 127.0.0.1 or use subpath reverse-proxy prefixes', async () => {
    const registry = new RemoteTransportRegistry();
    const closeEvilLoopback = vi.fn(async () => undefined);
    const closeSubpath = vi.fn(async () => undefined);

    registry.register('evil-loopback', {
      requiresLoopback: true,
      async open() {
        return {
          url: 'http://127.0.0.1:41001',
          origin: 'http://127.0.0.1:41001',
          close: closeEvilLoopback,
        };
      },
    });

    registry.register('subpath-proxy', {
      requiresLoopback: false,
      async open() {
        return {
          url: 'https://proxy.example.com/hosts/a/../b',
          origin: 'https://proxy.example.com',
          close: closeSubpath,
        };
      },
    });

    await expect(
      registry.open({ id: 'host-1', name: 'Bad Tunnel', transportType: 'evil-loopback' }),
    ).rejects.toMatchObject({ code: 'LOOPBACK_FORBIDDEN' });
    expect(closeEvilLoopback).toHaveBeenCalledTimes(1);

    await expect(
      registry.open({ id: 'host-2', name: 'Bad Proxy', transportType: 'subpath-proxy' }),
    ).rejects.toMatchObject({ code: 'SUBPATH_PROXY_FORBIDDEN' });
    expect(closeSubpath).toHaveBeenCalledTimes(1);
  });

  it('prevents duplicate provider registration and validates transport kind syntax', () => {
    const registry = new RemoteTransportRegistry();
    const noopProvider = {
      async open() {
        return { url: 'https://example.com', origin: 'https://example.com', close: async () => undefined };
      },
    };

    const dispose = registry.register('tailscale', noopProvider);
    expect(() => registry.register('tailscale', noopProvider)).toThrow(RemoteTransportError);
    expect(() => registry.register('UPPER', noopProvider)).toThrow(RemoteTransportError);
    expect(() => registry.register('a', noopProvider)).toThrow(RemoteTransportError);

    dispose();
    // Re-registration succeeds after disposal.
    const dispose2 = registry.register('tailscale', noopProvider);
    expect(registry.has('tailscale')).toBe(true);
    dispose2();
  });
});
