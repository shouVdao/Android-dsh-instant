import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AndroidCapabilityError } from '@dsh-instant/dsh-android';

import { CapabilityClient } from '../src/client.js';
import { CAPABILITY_METHODS } from '../src/frames.js';
import { FakeTransport, FakeTransportFactory } from './fakes.js';

function makeClient(factory: FakeTransportFactory, defaultTimeoutMs = 5000): CapabilityClient {
  return new CapabilityClient({ transport: factory, defaultTimeoutMs });
}

async function flush(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

describe('CapabilityClient', () => {
  let factory: FakeTransportFactory;
  let transport: FakeTransport;
  let client: CapabilityClient;

  beforeEach(() => {
    vi.useFakeTimers();
    factory = new FakeTransportFactory();
    transport = factory.transport;
    client = makeClient(factory);
  });

  afterEach(() => {
    client.dispose();
    vi.useRealTimers();
  });

  it('sends a well-formed request and resolves the response', async () => {
    const promise = client.request(CAPABILITY_METHODS.deviceInfo, undefined);
    await flush();

    expect(factory.connectCalls).toBe(1);
    const request = transport.requests()[0];
    expect(request).toMatchObject({
      id: 1,
      method: 'device.info',
      timeoutMs: 5000,
    });
    expect(request?.params).toBeUndefined();

    transport.respond(1, { platform: 'android' });
    await expect(promise).resolves.toEqual({ platform: 'android' });
    expect(client.pendingCount).toBe(0);
  });

  it('propagates a native error frame as AndroidCapabilityError', async () => {
    const promise = client.request(CAPABILITY_METHODS.cameraScanQr, {});
    await flush();
    transport.fail(1, 'PERMISSION_DENIED', 'camera permission denied');

    const error = await promise.catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(AndroidCapabilityError);
    expect(error).toMatchObject({ code: 'PERMISSION_DENIED', message: 'camera permission denied' });
    expect(client.pendingCount).toBe(0);
  });

  it('rejects with TIMEOUT and sends a cancel frame after the deadline', async () => {
    const promise = client.request(CAPABILITY_METHODS.filesPickDocument, {}, { timeoutMs: 50 });
    await flush();
    const rejection = expect(promise).rejects.toMatchObject({ code: 'TIMEOUT', retryable: true });

    await vi.advanceTimersByTimeAsync(51);
    await rejection;

    const cancel = transport.frames().find((frame) => frame.kind === 'cancel');
    expect(cancel).toMatchObject({ kind: 'cancel', id: 1, reason: 'timeout' });
    expect(client.pendingCount).toBe(0);
  });

  it('sends a cancel frame and rejects USER_CANCELLED when aborted', async () => {
    const controller = new AbortController();
    const promise = client.request(CAPABILITY_METHODS.cameraScanQr, {}, {
      signal: controller.signal,
      timeoutMs: 10_000,
    });
    await flush();

    controller.abort('user left');
    await expect(promise).rejects.toMatchObject({ code: 'USER_CANCELLED' });

    const cancel = transport.frames().find((frame) => frame.kind === 'cancel');
    expect(cancel).toMatchObject({ kind: 'cancel', id: 1, reason: 'aborted' });
    expect(client.pendingCount).toBe(0);
  });

  it('sees explicit abort before send without writing to the wire', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      client.request(CAPABILITY_METHODS.clipboardReadText, undefined, { signal: controller.signal }),
    ).rejects.toMatchObject({ code: 'USER_CANCELLED' });
    expect(transport.sent).toHaveLength(0);
  });

  it('rejects every pending request when the channel closes', async () => {
    const first = client.request(CAPABILITY_METHODS.clipboardReadText, undefined);
    const second = client.request(CAPABILITY_METHODS.deviceInfo, undefined);
    await flush();
    expect(client.pendingCount).toBe(2);

    transport.remoteClose(new Error('peer gone'));
    await expect(first).rejects.toMatchObject({ code: 'UNAVAILABLE', retryable: true });
    await expect(second).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(client.pendingCount).toBe(0);
  });

  it('rejects pending work and closes the transport on dispose (unload cleanup)', async () => {
    const first = client.request(CAPABILITY_METHODS.clipboardReadText, undefined);
    const second = client.request(CAPABILITY_METHODS.deviceInfo, undefined);
    await flush();
    expect(transport.closed).toBe(false);

    client.dispose();
    await expect(first).rejects.toMatchObject({ code: 'UNAVAILABLE', message: /unloaded/ });
    await expect(second).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(client.pendingCount).toBe(0);
    expect(transport.closed).toBe(true);

    await expect(client.request(CAPABILITY_METHODS.deviceInfo, undefined)).rejects.toMatchObject({
      code: 'UNAVAILABLE',
    });
    // No timer should fire after dispose.
    await vi.advanceTimersByTimeAsync(10_000);
  });

  it('keeps concurrent request ids distinct and correlates out-of-order responses', async () => {
    const first = client.request(CAPABILITY_METHODS.clipboardReadText, undefined);
    const second = client.request(CAPABILITY_METHODS.deviceInfo, undefined);
    await flush();

    const requests = transport.requests();
    expect(requests.map((request) => request.id)).toEqual([1, 2]);

    // Answer the second request first.
    transport.respond(2, { platform: 'android' });
    transport.respond(1, { text: 'hello' });

    await expect(second).resolves.toEqual({ platform: 'android' });
    await expect(first).resolves.toEqual({ text: 'hello' });
    expect(client.pendingCount).toBe(0);
  });

  it('delivers events and reports malformed frames', async () => {
    const events: unknown[] = [];
    const errors: string[] = [];
    const observed = new CapabilityClient({
      transport: factory,
      onProtocolError: (message) => errors.push(message),
    });
    observed.onEvent((event) => events.push(event));

    try {
      const promise = observed.request(CAPABILITY_METHODS.deviceInfo, undefined);
      await flush();
      const id = transport.lastRequestId();

      transport.emitRaw('not json\n');
      transport.emitEvent('share.received', { files: [] });
      transport.respond(id, { platform: 'android' });

      await expect(promise).resolves.toEqual({ platform: 'android' });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ kind: 'event', event: 'share.received' });
      expect(errors).toHaveLength(1);
      expect(errors[0]).toMatch(/invalid capability frame/);
    } finally {
      observed.dispose();
    }
  });
});
