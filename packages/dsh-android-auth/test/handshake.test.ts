import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { describe, expect, it } from 'vitest';

import {
  AndroidAuthHandshakeEnd,
  createSocketFrameChannel,
  HOST_AUTH_PROTOCOL_VERSION,
  receiveAndroidCredential,
} from '../src/index.js';

class MockChannel extends EventEmitter {
  connected = true;
}

const FUTURE_ISO = '2099-01-01T00:00:00.000Z';
const PAST_ISO = '2020-01-01T00:00:00.000Z';

function makeCredential(): string {
  return randomBytes(32).toString('base64url');
}

function makeFrame(credential: string = makeCredential()): Record<string, unknown> {
  return {
    type: 'auth-credential',
    protocolVersion: HOST_AUTH_PROTOCOL_VERSION,
    credential,
    expiresAt: FUTURE_ISO,
    singleUse: true,
  };
}

describe('receiveAndroidCredential', () => {
  it('accepts one valid auth-credential frame and ignores unrelated frames', async () => {
    const channel = new MockChannel();
    const receipt = receiveAndroidCredential(channel);
    const secret = makeCredential();

    channel.emit('message', { type: 'unrelated' });
    channel.emit('message', makeFrame(secret));

    expect(await receipt.credential).toBe(secret);
    expect(receipt.signal.aborted).toBe(false);
    expect(channel.listenerCount('message')).toBe(1);

    receipt.dispose();
    expect(channel.listenerCount('message')).toBe(0);
    expect(channel.listenerCount('disconnect')).toBe(0);
  });

  it.each([
    ['missing credential', { type: 'auth-credential', protocolVersion: 1, expiresAt: FUTURE_ISO }],
    ['short credential', { type: 'auth-credential', protocolVersion: 1, credential: 'short-bad-secret', expiresAt: FUTURE_ISO }],
    ['non-canonical base64url', { type: 'auth-credential', protocolVersion: 1, credential: `${'A'.repeat(42)}B`, expiresAt: FUTURE_ISO }],
    ['wrong protocolVersion', { type: 'auth-credential', protocolVersion: 2, credential: makeCredential(), expiresAt: FUTURE_ISO }],
    ['missing expiresAt', { type: 'auth-credential', protocolVersion: 1, credential: makeCredential() }],
    ['expired timestamp', { type: 'auth-credential', protocolVersion: 1, credential: makeCredential(), expiresAt: PAST_ISO }],
    ['singleUse false', { type: 'auth-credential', protocolVersion: 1, credential: makeCredential(), expiresAt: FUTURE_ISO, singleUse: false }],
    ['unknown extra property', { type: 'auth-credential', protocolVersion: 1, credential: makeCredential(), expiresAt: FUTURE_ISO, extra: true }],
  ])('rejects malformed frame (%s) without echoing credential', async (_label, frame) => {
    const channel = new MockChannel();
    const receipt = receiveAndroidCredential(channel);

    channel.emit('message', frame);

    await expect(receipt.credential).rejects.toThrow('Android authentication message is invalid');
    expect(receipt.signal.aborted).toBe(true);
    expect(receipt.signal.reason).not.toBeInstanceOf(AndroidAuthHandshakeEnd);
    expect(String(receipt.signal.reason)).not.toContain('short-bad-secret');
    expect(channel.listenerCount('message')).toBe(0);
    expect(channel.listenerCount('disconnect')).toBe(0);
  });

  it.each([true, false])('rejects duplicate auth-credential before await (same: %s)', async (same) => {
    const channel = new MockChannel();
    const receipt = receiveAndroidCredential(channel);
    const first = makeCredential();
    const second = same ? first : makeCredential();

    channel.emit('message', makeFrame(first));
    channel.emit('message', makeFrame(second));

    expect(await receipt.credential).toBe(first);
    expect(receipt.signal.aborted).toBe(true);
    expect(() => {
      receipt.signal.throwIfAborted();
    }).toThrow('Android authentication credential already received');
    expect(receipt.signal.reason).not.toBeInstanceOf(AndroidAuthHandshakeEnd);
    expect(String(receipt.signal.reason)).not.toContain(first);
    expect(String(receipt.signal.reason)).not.toContain(second);
    expect(channel.listenerCount('message')).toBe(0);
  });

  it.each([true, false])('aborts channel on duplicate auth-credential after await (same: %s)', async (same) => {
    const channel = new MockChannel();
    const receipt = receiveAndroidCredential(channel);
    const first = makeCredential();
    const second = same ? first : makeCredential();

    channel.emit('message', makeFrame(first));
    await receipt.credential;
    expect(receipt.signal.aborted).toBe(false);

    channel.emit('message', makeFrame(second));
    expect(receipt.signal.aborted).toBe(true);
    expect(String(receipt.signal.reason)).toContain('already received');
    expect(String(receipt.signal.reason)).not.toContain(first);
    expect(String(receipt.signal.reason)).not.toContain(second);
    expect(channel.listenerCount('message')).toBe(0);
  });

  it.each(['disconnected', 'shutdown'] as const)(
    'ends pending handshake cleanly on parent %s',
    async (kind) => {
      const channel = new MockChannel();
      const receipt = receiveAndroidCredential(channel);

      if (kind === 'disconnected') channel.emit('disconnect');
      else channel.emit('message', { type: 'shutdown', protocolVersion: 1 });

      await expect(receipt.credential).rejects.toBeInstanceOf(AndroidAuthHandshakeEnd);
      expect(receipt.signal.aborted).toBe(true);
      expect(receipt.signal.reason).toMatchObject({ kind });
      expect(channel.listenerCount('message')).toBe(0);
      expect(channel.listenerCount('disconnect')).toBe(0);
    },
  );

  it('refuses a channel that is already disconnected before waiting', async () => {
    const channel = new MockChannel();
    channel.connected = false;
    const receipt = receiveAndroidCredential(channel);

    await expect(receipt.credential).rejects.toBeInstanceOf(AndroidAuthHandshakeEnd);
    expect(receipt.signal.reason).toMatchObject({ kind: 'disconnected' });
    expect(channel.listenerCount('message')).toBe(0);
  });

  it('times out if the parent never sends a credential', async () => {
    const channel = new MockChannel();
    const receipt = receiveAndroidCredential(channel, { timeoutMs: 25 });

    await expect(receipt.credential).rejects.toBeInstanceOf(AndroidAuthHandshakeEnd);
    expect(receipt.signal.reason).toMatchObject({ kind: 'timeout' });
    expect(channel.listenerCount('message')).toBe(0);
  });
});

describe('createSocketFrameChannel', () => {
  it('delivers split JSON lines and aborts on duplicate or socket close', async () => {
    const stream = new PassThrough();
    const channel = createSocketFrameChannel(stream);
    const receipt = receiveAndroidCredential(channel);
    const secret = makeCredential();
    const line = `${JSON.stringify(makeFrame(secret))}\n`;

    // Write in two chunks to verify line framing.
    stream.write(line.slice(0, 20));
    stream.write(line.slice(20));

    expect(await receipt.credential).toBe(secret);
    expect(receipt.signal.aborted).toBe(false);

    // Closing the parent socket ends the handshake signal.
    stream.destroy();
    await new Promise((resolve) => setImmediate(resolve));
    expect(receipt.signal.aborted).toBe(true);
    expect(receipt.signal.reason).toMatchObject({ kind: 'disconnected' });
    channel.close();
  });

  it('fails closed when corrupted JSON arrives on the private socket', async () => {
    const stream = new PassThrough();
    const channel = createSocketFrameChannel(stream);
    const receipt = receiveAndroidCredential(channel);

    stream.write('{not valid json\n');

    await expect(receipt.credential).rejects.toThrow('Android authentication message is invalid');
    expect(receipt.signal.aborted).toBe(true);
    channel.close();
  });
});
