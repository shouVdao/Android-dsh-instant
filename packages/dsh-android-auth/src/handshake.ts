import { Buffer } from 'node:buffer';
import { EventEmitter } from 'node:events';
import type { Duplex } from 'node:stream';

import { isValidAndroidCredential } from './credential.js';

/** Contract protocol version shared with `@dsh-instant/android-protocol`. */
export const HOST_AUTH_PROTOCOL_VERSION = 1;

/** Maximum frame size in UTF-8 bytes accepted on the private IPC socket. */
export const MAX_IPC_FRAME_BYTES = 1_048_576;

const ALLOWED_AUTH_CREDENTIAL_KEYS = new Set([
  'type',
  'protocolVersion',
  'credential',
  'credentialId',
  'expiresAt',
  'singleUse',
]);

/** Minimal parent-IPC interface consumed by {@link receiveAndroidCredential}. */
export interface AndroidAuthChannel {
  readonly connected: boolean;
  on(event: 'message', listener: (message: unknown) => void): unknown;
  on(event: 'disconnect', listener: () => void): unknown;
  off(event: 'message', listener: (message: unknown) => void): unknown;
  off(event: 'disconnect', listener: () => void): unknown;
}

/** Normal parent termination or deadline expiry before/after credential delivery. */
export class AndroidAuthHandshakeEnd extends Error {
  constructor(readonly kind: 'shutdown' | 'disconnected' | 'timeout') {
    super(
      kind === 'shutdown'
        ? 'Android authentication cancelled by shutdown'
        : kind === 'timeout'
          ? 'Android authentication timed out waiting for credential'
          : 'Android authentication channel disconnected',
    );
    this.name = 'AndroidAuthHandshakeEnd';
  }
}

/** One single-use credential receipt and the lifetime of its private IPC channel. */
export interface AndroidCredentialReceipt {
  /** Resolves once with the validated 256-bit base64url credential. */
  readonly credential: Promise<string>;
  /** Aborts on disconnect, shutdown, timeout, malformed input, duplicate delivery, or disposal. */
  readonly signal: AbortSignal;
  /** Detach private IPC listeners and cancel any pending wait. */
  dispose(): void;
}

export interface ReceiveAndroidCredentialOptions {
  /** Optional deadline in milliseconds to wait for the initial credential frame. */
  readonly timeoutMs?: number;
  /** Clock function for `expiresAt` validation (defaults to `Date.now`). */
  readonly now?: () => number;
}

function validateAuthCredentialFrame(message: Record<string, unknown>, nowMs: number): string | undefined {
  for (const key of Object.keys(message)) {
    if (!ALLOWED_AUTH_CREDENTIAL_KEYS.has(key)) {
      return undefined;
    }
  }
  if (message['protocolVersion'] !== HOST_AUTH_PROTOCOL_VERSION) {
    return undefined;
  }
  const credential = message['credential'];
  if (!isValidAndroidCredential(credential)) {
    return undefined;
  }
  const expiresAt = message['expiresAt'];
  if (typeof expiresAt !== 'string' || expiresAt.length === 0) {
    return undefined;
  }
  const parsedExpiry = Date.parse(expiresAt);
  if (!Number.isFinite(parsedExpiry) || parsedExpiry <= nowMs) {
    return undefined;
  }
  if ('singleUse' in message && message['singleUse'] !== true) {
    return undefined;
  }
  if ('credentialId' in message) {
    const id = message['credentialId'];
    if (typeof id !== 'string' || id.length === 0 || id.length > 64) {
      return undefined;
    }
  }
  return credential;
}

/**
 * Installs a single-use credential listener on the private parent IPC channel.
 *
 * Must be installed BEFORE the host emits its `starting` frame so a fast shell reply
 * can never race ahead of the listener.
 *
 * - Rejects malformed `auth-credential` frames without echoing credential bytes.
 * - Rejects duplicate `auth-credential` frames (same or different value, before or after
 *   resolution) by aborting `signal` with a non-{@link AndroidAuthHandshakeEnd} error.
 * - Distinguishes clean parent `shutdown` / `disconnect` / `timeout` via
 *   {@link AndroidAuthHandshakeEnd}.
 */
export function receiveAndroidCredential(
  channel: AndroidAuthChannel,
  options: ReceiveAndroidCredentialOptions = {},
): AndroidCredentialReceipt {
  let resolveCredential!: (value: string) => void;
  let rejectCredential!: (reason: Error) => void;
  const credentialPromise = new Promise<string>((resolve, reject) => {
    resolveCredential = resolve;
    rejectCredential = reject;
  });
  // Prevent unhandled-rejection crashes if the caller observes `signal` before awaiting `credential`.
  credentialPromise.catch(() => {});

  const lifetime = new AbortController();
  const now = options.now ?? Date.now;
  let received = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const clearTimer = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  const detach = (): void => {
    clearTimer();
    channel.off('message', onMessage);
    channel.off('disconnect', onDisconnect);
  };

  const end = (error: Error): void => {
    if (lifetime.signal.aborted) return;
    detach();
    lifetime.abort(error);
    rejectCredential(error);
  };

  const onDisconnect = (): void => {
    end(new AndroidAuthHandshakeEnd('disconnected'));
  };

  const onMessage = (message: unknown): void => {
    if (typeof message !== 'object' || message === null || Array.isArray(message)) {
      return;
    }
    const record = message as Record<string, unknown>;
    const type = record['type'];
    if (type === 'shutdown') {
      end(new AndroidAuthHandshakeEnd('shutdown'));
      return;
    }
    if (type !== 'auth-credential') {
      return;
    }
    if (received) {
      end(new Error('Android authentication credential already received'));
      return;
    }
    const valid = validateAuthCredentialFrame(record, now());
    if (valid === undefined) {
      end(new Error('Android authentication message is invalid'));
      return;
    }
    received = true;
    clearTimer();
    resolveCredential(valid);
  };

  channel.on('message', onMessage);
  channel.on('disconnect', onDisconnect);

  if (!channel.connected) {
    onDisconnect();
  } else if (options.timeoutMs !== undefined && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0) {
    timer = setTimeout(() => {
      if (!received) {
        end(new AndroidAuthHandshakeEnd('timeout'));
      }
    }, options.timeoutMs);
    timer.unref?.();
  }

  return {
    credential: credentialPromise,
    signal: lifetime.signal,
    dispose() {
      end(new Error('Android authentication receiver disposed'));
    },
  };
}

export interface SocketFrameChannel extends AndroidAuthChannel {
  /** Detach all listeners from the underlying socket. */
  close(): void;
}

/**
 * Adapts a newline-delimited JSON Unix domain socket (or any Duplex stream) to
 * {@link AndroidAuthChannel}.
 *
 * Malformed JSON lines or oversized frames emit a synthetic invalid `auth-credential`
 * message so the handshake fails closed instead of silently ignoring a corrupted frame.
 */
export function createSocketFrameChannel(
  socket: Duplex,
  maxFrameBytes: number = MAX_IPC_FRAME_BYTES,
): SocketFrameChannel {
  const emitter = new EventEmitter();
  let connected = !socket.destroyed && socket.readable && socket.writable;
  let buffer = '';

  const emitDisconnect = (): void => {
    if (!connected) return;
    connected = false;
    emitter.emit('disconnect');
  };

  const onData = (chunk: Buffer | string): void => {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    buffer += text;
    if (Buffer.byteLength(buffer, 'utf8') > maxFrameBytes && !buffer.includes('\n')) {
      buffer = '';
      emitter.emit('message', { type: 'auth-credential', invalid: true });
      return;
    }
    let newlineIndex = buffer.indexOf('\n');
    while (newlineIndex >= 0) {
      const line = buffer.slice(0, newlineIndex).trim();
      buffer = buffer.slice(newlineIndex + 1);
      newlineIndex = buffer.indexOf('\n');
      if (line.length === 0) continue;
      if (Buffer.byteLength(line, 'utf8') > maxFrameBytes) {
        emitter.emit('message', { type: 'auth-credential', invalid: true });
        continue;
      }
      try {
        emitter.emit('message', JSON.parse(line));
      } catch {
        emitter.emit('message', { type: 'auth-credential', invalid: true });
      }
    }
  };

  socket.on('data', onData);
  socket.once('close', emitDisconnect);
  socket.once('end', emitDisconnect);
  socket.once('error', emitDisconnect);

  return {
    get connected(): boolean {
      return connected && !socket.destroyed;
    },
    on(event: 'message' | 'disconnect', listener: (...args: unknown[]) => void) {
      emitter.on(event, listener);
      return this;
    },
    off(event: 'message' | 'disconnect', listener: (...args: unknown[]) => void) {
      emitter.off(event, listener);
      return this;
    },
    close() {
      socket.off('data', onData);
      socket.off('close', emitDisconnect);
      socket.off('end', emitDisconnect);
      socket.off('error', emitDisconnect);
      emitDisconnect();
    },
  };
}
