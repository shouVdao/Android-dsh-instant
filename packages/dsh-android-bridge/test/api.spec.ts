import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AndroidCapabilityError } from '@dsh-instant/dsh-android';

import { CapabilityClient } from '../src/client.js';
import { CAPABILITY_METHODS } from '../src/frames.js';
import { createAndroidCapabilityApi, type CapabilityApiBundle } from '../src/api.js';
import { FakeTransport, FakeTransportFactory } from './fakes.js';

const DEVICE_INFO = {
  platform: 'android' as const,
  sdkInt: 35,
  release: '15',
  manufacturer: 'Google',
  model: 'Pixel 8',
  supportedAbis: ['arm64-v8a'],
  appVersionName: '0.1.0',
  appVersionCode: 1,
  screenWidthPx: 1080,
  screenHeightPx: 2400,
  densityDpi: 420,
  orientation: 'portrait' as const,
  locale: 'en-US',
  nightMode: false,
  appState: 'background' as const,
};

describe('createAndroidCapabilityApi', () => {
  let factory: FakeTransportFactory;
  let transport: FakeTransport;
  let client: CapabilityClient;
  let bundle: CapabilityApiBundle;

  beforeEach(() => {
    vi.useFakeTimers();
    factory = new FakeTransportFactory();
    transport = factory.transport;
    client = new CapabilityClient({ transport: factory, defaultTimeoutMs: 5000 });
    bundle = createAndroidCapabilityApi(client);
  });

  afterEach(() => {
    client.dispose();
    vi.useRealTimers();
  });

  async function nextRequest(): Promise<{ id: number; method: string; params?: unknown }> {
    await vi.advanceTimersByTimeAsync(0);
    const requests = transport.requests();
    const request = requests.at(-1);
    if (request === undefined) throw new Error('no request sent');
    return request;
  }

  it('posts notifications with background-only default and parses the receipt', async () => {
    const promise = bundle.api.notifications.post({
      title: 'Turn finished',
      body: 'main',
      sessionId: 's1',
      category: 'agent-turn',
    });
    const request = await nextRequest();
    expect(request.method).toBe(CAPABILITY_METHODS.notificationsPost);
    expect(request.params).toEqual({
      title: 'Turn finished',
      body: 'main',
      sessionId: 's1',
      category: 'agent-turn',
      onlyWhenBackground: true,
    });

    transport.respond(request.id, { posted: false, suppressedBy: 'foreground' });
    await expect(promise).resolves.toEqual({ posted: false, suppressedBy: 'foreground' });
  });

  it('cancels by key and validates the result', async () => {
    const promise = bundle.api.notifications.cancel({ key: 'turn:s1:3' });
    const request = await nextRequest();
    expect(request.params).toEqual({ key: 'turn:s1:3' });

    transport.respond(request.id, { cancelled: true });
    await expect(promise).resolves.toBe(true);

    await expect(bundle.api.notifications.cancel({})).rejects.toBeInstanceOf(TypeError);
  });

  it('maps files.pickDocument to a staged app-private copy', async () => {
    const promise = bundle.api.files.pickDocument({ mimeTypes: ['image/*'], maxBytes: 1024 });
    const request = await nextRequest();
    expect(request).toMatchObject({
      method: CAPABILITY_METHODS.filesPickDocument,
      params: { mimeTypes: ['image/*'], maxBytes: 1024 },
    });

    transport.respond(request.id, {
      name: 'photo.jpg',
      mimeType: 'image/jpeg',
      size: 512,
      path: '/data/user/0/dev.dshinstant.app/cache/capability-picked/a.jpg',
    });
    await expect(promise).resolves.toMatchObject({ name: 'photo.jpg', size: 512 });
  });

  it('rejects malformed native responses with UNAVAILABLE', async () => {
    const promise = bundle.api.files.pickDocument();
    const request = await nextRequest();
    transport.respond(request.id, { name: 'x' });

    const error = await promise.catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(AndroidCapabilityError);
    expect(error).toMatchObject({ code: 'UNAVAILABLE' });
  });

  it('scans QR, reads/writes clipboard and haptics', async () => {
    const scan = bundle.api.camera.scanQr({ prompt: '扫描', formats: ['qr'] });
    const scanRequest = await nextRequest();
    expect(scanRequest.params).toEqual({ prompt: '扫描', formats: ['qr'] });
    transport.respond(scanRequest.id, { text: 'https://example.test/?token=secret123456', format: 'QR_CODE' });
    await expect(scan).resolves.toMatchObject({ format: 'QR_CODE' });

    const read = bundle.api.clipboard.readText();
    const readRequest = await nextRequest();
    transport.respond(readRequest.id, { text: 'copied' });
    await expect(read).resolves.toBe('copied');

    const write = bundle.api.clipboard.writeText('hello');
    const writeRequest = await nextRequest();
    expect(writeRequest.params).toEqual({ text: 'hello' });
    transport.respond(writeRequest.id, {});
    await expect(write).resolves.toBeUndefined();

    const impact = bundle.api.haptics.impact('light');
    const hapticRequest = await nextRequest();
    expect(hapticRequest.params).toEqual({ style: 'light' });
    transport.respond(hapticRequest.id, {});
    await expect(impact).resolves.toBeUndefined();
  });

  it('rejects oversized clipboard writes before touching the wire', async () => {
    await expect(bundle.api.clipboard.writeText('x'.repeat(300_000))).rejects.toMatchObject({
      code: 'PAYLOAD_TOO_LARGE',
    });
    expect(transport.sent).toHaveLength(0);
  });

  it('parses sanitized device info', async () => {
    const promise = bundle.api.device.info();
    const request = await nextRequest();
    expect(request.method).toBe(CAPABILITY_METHODS.deviceInfo);
    transport.respond(request.id, DEVICE_INFO);
    await expect(promise).resolves.toEqual(DEVICE_INFO);
  });

  it('buffers a share until the first handler subscribes, then fans out', async () => {
    const seen: unknown[] = [];
    bundle.dispatchShare({
      files: [
        {
          name: 'a.txt',
          mimeType: 'text/plain',
          size: 3,
          path: '/data/user/0/dev.dshinstant.app/files/incoming-shares/x.txt',
          receivedAt: '2026-01-01T00:00:00Z',
        },
      ],
      text: 'hi',
      receivedAt: '2026-01-01T00:00:00Z',
      providerPackages: ['com.example'],
    });

    const unsubscribe = bundle.api.share.onIncoming((payload) => {
      seen.push(payload);
    });
    expect(seen).toHaveLength(1);

    const second = vi.fn();
    const unsubscribeSecond = bundle.api.share.onIncoming(second);
    bundle.dispatchShare({
      files: [
        {
          name: 'b.txt',
          mimeType: 'text/plain',
          size: 1,
          path: '/data/user/0/dev.dshinstant.app/files/incoming-shares/y.txt',
          receivedAt: '2026-01-01T00:00:01Z',
        },
      ],
      receivedAt: '2026-01-01T00:00:01Z',
      providerPackages: [],
    });
    expect(seen).toHaveLength(2);
    expect(second).toHaveBeenCalledTimes(1);

    unsubscribe();
    unsubscribeSecond();
    bundle.dispatchShare({ files: [] });
    expect(seen).toHaveLength(2);
  });

  it('drops share payloads that exceed the import cap or are malformed', () => {
    const handler = vi.fn();
    bundle.api.share.onIncoming(handler);

    bundle.dispatchShare({
      files: [
        {
          name: 'big.bin',
          mimeType: 'application/octet-stream',
          size: 33_554_433,
          path: '/data/user/0/dev.dshinstant.app/files/incoming-shares/big.bin',
          receivedAt: '2026-01-01T00:00:00Z',
        },
      ],
      receivedAt: '2026-01-01T00:00:00Z',
      providerPackages: [],
    });
    bundle.dispatchShare(null);
    bundle.dispatchShare({ files: [{ name: 1 }] });

    expect(handler).not.toHaveBeenCalled();
  });

  it('parses notification click events and drops invalid ones', () => {
    expect(
      bundle.parseNotificationClick({
        notificationId: 7,
        key: 'turn:s1:2',
        sessionId: 's1',
        category: 'agent-turn',
        clickedAt: '2026-01-01T00:00:00Z',
      }),
    ).toEqual({
      notificationId: 7,
      key: 'turn:s1:2',
      sessionId: 's1',
      category: 'agent-turn',
      clickedAt: '2026-01-01T00:00:00Z',
    });
    expect(bundle.parseNotificationClick({ notificationId: 'seven' })).toBeUndefined();
    expect(bundle.parseNotificationClick(undefined)).toBeUndefined();
  });

  it('proxies hosts and sshKeys capability calls and dispatches host/network events', async () => {
    const listPromise = bundle.api.hosts!.list();
    const listReq = await nextRequest();
    expect(listReq.method).toBe(CAPABILITY_METHODS.hostsList);
    transport.respond(listReq.id, {
      registryJson: '{"schemaVersion":1,"hosts":[]}',
      selectedHostId: null,
      profileMode: 'android-client',
    });
    await expect(listPromise).resolves.toEqual({
      registryJson: '{"schemaVersion":1,"hosts":[]}',
      selectedHostId: null,
      profileMode: 'android-client',
    });

    const syncPromise = bundle.api.hosts!.sync({
      registryJson: '{"schemaVersion":1,"hosts":[]}',
      selectedHostId: 'laptop-1',
    });
    const syncReq = await nextRequest();
    expect(syncReq.method).toBe(CAPABILITY_METHODS.hostsSync);
    transport.respond(syncReq.id, { ok: true });
    await expect(syncPromise).resolves.toBeUndefined();

    const switchPromise = bundle.api.hosts!.switchTo({
      hostId: 'laptop-1',
      origin: 'http://192.168.1.20:3080',
      transportType: 'direct',
    });
    const switchReq = await nextRequest();
    expect(switchReq.method).toBe(CAPABILITY_METHODS.hostsSwitchTo);
    transport.respond(switchReq.id, { switched: true });
    await expect(switchPromise).resolves.toEqual({ switched: true });

    const importPromise = bundle.api.sshKeys!.importKey({
      label: 'Work Laptop',
      privateKeyPem: '-----BEGIN OPENSSH PRIVATE KEY-----\ntest\n-----END OPENSSH PRIVATE KEY-----',
    });
    const importReq = await nextRequest();
    expect(importReq.method).toBe(CAPABILITY_METHODS.sshKeysImport);
    transport.respond(importReq.id, {
      identityRef: 'work-laptop',
      label: 'Work Laptop',
      fingerprint: 'SHA256:abc123',
      createdAt: '2026-01-01T00:00:00Z',
    });
    await expect(importPromise).resolves.toMatchObject({ identityRef: 'work-laptop' });

    const activations: unknown[] = [];
    bundle.dispatchHostActivate({ hostId: 'tunnel-a', requestedAt: '2026-01-01T00:00:00Z' });
    const offActivate = bundle.api.hosts!.onActivateRequest((event) => {
      activations.push(event);
    });
    expect(activations).toHaveLength(1);
    offActivate();

    const netEvents: unknown[] = [];
    const offNet = bundle.api.hosts!.onNetworkChanged((event) => {
      netEvents.push(event);
    });
    bundle.dispatchNetworkChanged({ online: true, transport: 'wifi', changedAt: '2026-01-01T00:00:01Z' });
    expect(netEvents).toHaveLength(1);
    offNet();
  });
});
