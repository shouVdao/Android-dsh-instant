import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  ANDROID_NOTIFICATION_CLICKED_EVENT,
  ANDROID_SERVICE_NAME,
  AndroidCapabilityError,
  type AndroidCapabilityApi,
} from '@dsh-instant/dsh-android';

import { apply, type AndroidBridgeContext } from '../src/index.js';
import { FakeTransport, FakeTransportFactory } from './fakes.js';

function makeContext(): {
  ctx: AndroidBridgeContext;
  provided: Map<string, unknown>;
  emitted: { event: string; args: unknown[] }[];
  dispose: () => void;
} {
  const provided = new Map<string, unknown>();
  const emitted: { event: string; args: unknown[] }[] = [];
  let cleanup: (() => void) | undefined;
  const ctx: AndroidBridgeContext = {
    provide(name, value) {
      provided.set(name, value);
      return () => {
        provided.delete(name);
      };
    },
    effect(callback) {
      cleanup = callback() ?? undefined;
      return () => {
        cleanup?.();
      };
    },
    emit(event, ...args) {
      emitted.push({ event, args });
      return true;
    },
  };
  return {
    ctx,
    provided,
    emitted,
    dispose: () => {
      cleanup?.();
    },
  };
}

describe('android bridge plugin', () => {
  const disposers: (() => void)[] = [];

  afterEach(() => {
    for (const dispose of disposers.splice(0)) dispose();
  });

  it('provides the android service and cleans it up on unload', async () => {
    const factory = new FakeTransportFactory();
    const harness = makeContext();
    disposers.push(harness.dispose);

    apply(harness.ctx, { transport: factory });
    expect(harness.provided.has(ANDROID_SERVICE_NAME)).toBe(true);
    const api = harness.provided.get(ANDROID_SERVICE_NAME) as AndroidCapabilityApi;

    const promise = api.device.info();
    await vi.waitFor(() => expect(factory.transport.requests().length).toBeGreaterThan(0));
    const request = factory.transport.requests().at(-1);
    expect(request?.method).toBe('device.info');
    factory.transport.respond(request?.id ?? 0, {
      platform: 'android',
      sdkInt: 35,
      release: '15',
      manufacturer: 'Google',
      model: 'Pixel',
      supportedAbis: ['arm64-v8a'],
      appVersionName: '0.1.0',
      appVersionCode: 1,
      screenWidthPx: 100,
      screenHeightPx: 200,
      densityDpi: 420,
      orientation: 'portrait',
      locale: 'en-US',
      nightMode: false,
      appState: 'foreground',
    });
    await expect(promise).resolves.toMatchObject({ appState: 'foreground' });

    harness.dispose();
    expect(harness.provided.has(ANDROID_SERVICE_NAME)).toBe(false);
    expect(factory.transport.closed).toBe(true);
    await expect(api.device.info()).rejects.toBeInstanceOf(AndroidCapabilityError);
  });

  it('re-emits notification clicks and routes share payloads to handlers', async () => {
    const factory = new FakeTransportFactory();
    const harness = makeContext();
    disposers.push(harness.dispose);
    apply(harness.ctx, { transport: factory });
    const api = harness.provided.get(ANDROID_SERVICE_NAME) as AndroidCapabilityApi;

    const shares: unknown[] = [];
    api.share.onIncoming((payload) => {
      shares.push(payload);
    });

    factory.transport.emitEvent('notification.clicked', {
      notificationId: 5,
      key: 'turn:s1:1',
      sessionId: 's1',
      category: 'agent-turn',
      clickedAt: '2026-01-01T00:00:00Z',
    });
    await vi.waitFor(() => expect(harness.emitted).toHaveLength(1));
    expect(harness.emitted).toEqual([
      {
        event: ANDROID_NOTIFICATION_CLICKED_EVENT,
        args: [
          {
            notificationId: 5,
            key: 'turn:s1:1',
            sessionId: 's1',
            category: 'agent-turn',
            clickedAt: '2026-01-01T00:00:00Z',
          },
        ],
      },
    ]);

    factory.transport.emitEvent('share.received', {
      files: [
        {
          name: 'photo.png',
          mimeType: 'image/png',
          size: 12,
          path: '/data/user/0/dev.dshinstant.app/files/incoming-shares/photo.png',
          receivedAt: '2026-01-01T00:00:01Z',
        },
      ],
      receivedAt: '2026-01-01T00:00:01Z',
      providerPackages: ['com.android.gallery'],
    });
    await vi.waitFor(() => expect(shares).toHaveLength(1));
  });

  it('provides a failing service instead of crashing when no socket is configured', async () => {
    const previous = process.env['DSH_ANDROID_CAPABILITY_SOCKET'];
    delete process.env['DSH_ANDROID_CAPABILITY_SOCKET'];
    const harness = makeContext();
    disposers.push(harness.dispose);
    try {
      apply(harness.ctx, { eagerConnect: false });
      const api = harness.provided.get(ANDROID_SERVICE_NAME) as AndroidCapabilityApi;
      await expect(api.device.info()).rejects.toMatchObject({
        code: 'UNAVAILABLE',
        message: expect.stringContaining('DSH_ANDROID_CAPABILITY_SOCKET'),
      });
    } finally {
      if (previous !== undefined) process.env['DSH_ANDROID_CAPABILITY_SOCKET'] = previous;
    }
  });

  it('keeps the transport from the host bootstrap when provided', () => {
    const factory: { connect: () => Promise<FakeTransport> } = {
      connect: () => Promise.resolve(new FakeTransport()),
    };
    const harness = makeContext();
    disposers.push(harness.dispose);
    apply(harness.ctx, { transport: factory, eagerConnect: false });
    expect(harness.provided.has(ANDROID_SERVICE_NAME)).toBe(true);
  });
});
