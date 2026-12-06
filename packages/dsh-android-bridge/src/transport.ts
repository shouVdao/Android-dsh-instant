/**
 * Transport abstraction for the private capability channel.
 *
 * A transport moves newline-delimited frame strings; parsing and correlation
 * belong to {@link CapabilityClient}. The default implementation dials the
 * app-private Unix socket that the Kotlin capability host creates. Tests inject
 * an in-memory transport instead.
 *
 * The socket path is not a secret: it lives under the app sandbox, the Kotlin
 * server verifies the peer UID, and the directory/socket are chmod 0700/0600.
 *
 * @module @dsh-instant/dsh-android-bridge
 */

import { Buffer } from 'node:buffer';
import { createConnection, type Socket } from 'node:net';

import { IPC_LIMITS } from '@dsh-instant/android-protocol';

import { AndroidCapabilityError } from '@dsh-instant/dsh-android';

import { FrameLineReader } from './frames.js';

export interface CapabilityTransport {
  /** Subscribe to complete frame lines. Returns an unsubscribe function. */
  onLine(listener: (line: string) => void): () => void;
  /** Subscribe to channel closure. Returns an unsubscribe function. */
  onClose(listener: (error?: Error) => void): () => void;
  /** Write one already-encoded frame line. Throws when the channel is closed. */
  send(line: string): void;
  close(): void;
}

export interface CapabilityTransportFactory {
  connect(signal?: AbortSignal): Promise<CapabilityTransport>;
}

export interface SocketTransportOptions {
  /** Absolute path of the Kotlin capability socket. */
  readonly socketPath: string;
  readonly maxFrameBytes?: number;
  /** Total connection attempts, including the first one (default 12). */
  readonly connectRetries?: number;
  /** Delay between attempts (default 250 ms). */
  readonly connectRetryDelayMs?: number;
  /** Per-attempt timeout (default 2000 ms). */
  readonly connectTimeoutMs?: number;
}

const DEFAULT_RETRIES = 12;
const DEFAULT_RETRY_DELAY_MS = 250;
const DEFAULT_CONNECT_TIMEOUT_MS = 2000;

class SocketTransport implements CapabilityTransport {
  readonly #socket: Socket;
  readonly #reader: FrameLineReader;
  readonly #lineListeners = new Set<(line: string) => void>();
  readonly #closeListeners = new Set<(error?: Error) => void>();
  /** Lines that arrived before the first listener attached (e.g. `ready`). */
  #buffered: string[] = [];
  #finished = false;
  #failure: Error | undefined;

  constructor(socket: Socket, maxFrameBytes: number) {
    this.#socket = socket;
    this.#reader = new FrameLineReader(maxFrameBytes, () => {
      // Oversized frames are dropped by the reader; the request will time out
      // rather than desynchronize the channel.
    });
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      const lines = this.#reader.push(chunk);
      if (lines.length === 0) return;
      if (this.#lineListeners.size === 0) {
        this.#buffered.push(...lines);
        return;
      }
      for (const line of lines) this.#emitLine(line);
    });
    socket.on('error', (error: Error) => {
      this.#finish(error);
    });
    socket.on('close', () => {
      this.#finish();
    });
  }

  onLine(listener: (line: string) => void): () => void {
    this.#lineListeners.add(listener);
    if (this.#buffered.length > 0) {
      const buffered = this.#buffered;
      this.#buffered = [];
      for (const line of buffered) this.#emitLine(line);
    }
    return () => {
      this.#lineListeners.delete(listener);
    };
  }

  onClose(listener: (error?: Error) => void): () => void {
    if (this.#finished) {
      listener(this.#failure);
      return () => {};
    }
    this.#closeListeners.add(listener);
    return () => {
      this.#closeListeners.delete(listener);
    };
  }

  send(line: string): void {
    if (this.#finished || this.#socket.destroyed) {
      throw new AndroidCapabilityError('UNAVAILABLE', 'Android capability channel is closed', { retryable: true });
    }
    this.#socket.write(line);
  }

  close(): void {
    this.#socket.destroy();
    this.#finish();
  }

  #emitLine(line: string): void {
    for (const listener of this.#lineListeners) {
      try {
        listener(line);
      } catch {
        // A subscriber must not break the channel.
      }
    }
  }

  #finish(error?: Error): void {
    if (this.#finished) return;
    this.#finished = true;
    this.#failure = error;
    for (const listener of this.#closeListeners) {
      try {
        listener(error);
      } catch {
        // Ignore subscriber failures during teardown.
      }
    }
    this.#closeListeners.clear();
  }
}

/** Create a factory that dials the Kotlin capability socket with retries. */
export function createSocketTransport(options: SocketTransportOptions): CapabilityTransportFactory {
  const maxFrameBytes = options.maxFrameBytes ?? IPC_LIMITS.maxFrameBytes;
  const retries = Math.max(1, options.connectRetries ?? DEFAULT_RETRIES);
  const retryDelayMs = Math.max(0, options.connectRetryDelayMs ?? DEFAULT_RETRY_DELAY_MS);
  const connectTimeoutMs = Math.max(1, options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS);

  return {
    async connect(signal?: AbortSignal): Promise<CapabilityTransport> {
      let lastError: Error | undefined;
      for (let attempt = 1; attempt <= retries; attempt += 1) {
        throwIfAborted(signal);
        try {
          const socket = await dialOnce(options.socketPath, connectTimeoutMs, signal);
          return new SocketTransport(socket, maxFrameBytes);
        } catch (error) {
          throwIfAborted(signal);
          lastError = error instanceof Error ? error : new Error(String(error));
          if (attempt === retries) break;
          await delay(retryDelayMs, signal);
        }
      }
      throw new AndroidCapabilityError(
        'UNAVAILABLE',
        `Android capability socket is unavailable at ${options.socketPath}: ${lastError?.message ?? 'unknown error'}`,
        { retryable: true, cause: lastError },
      );
    },
  };
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw new AndroidCapabilityError('USER_CANCELLED', 'connection attempt aborted', {
      cause: signal.reason,
    });
  }
}

function delay(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (ms === 0) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new AndroidCapabilityError('USER_CANCELLED', 'connection attempt aborted', { cause: signal?.reason }));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function dialOnce(socketPath: string, timeoutMs: number, signal: AbortSignal | undefined): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ path: socketPath });
    let settled = false;
    const finish = (error?: Error): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      socket.removeListener('connect', onConnect);
      socket.removeListener('error', onError);
      if (error === undefined) {
        resolve(socket);
      } else {
        socket.destroy();
        reject(error);
      }
    };
    const onConnect = (): void => {
      finish();
    };
    const onError = (error: Error): void => {
      finish(error);
    };
    const onAbort = (): void => {
      finish(new AndroidCapabilityError('USER_CANCELLED', 'connection attempt aborted', { cause: signal?.reason }));
    };
    const timer = setTimeout(() => {
      finish(new AndroidCapabilityError('TIMEOUT', `capability socket connect timed out after ${String(timeoutMs)} ms`));
    }, timeoutMs);

    socket.once('connect', onConnect);
    socket.once('error', onError);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Frame budget used by transports; exported for tests and documentation. */
export const CAPABILITY_MAX_FRAME_BYTES = IPC_LIMITS.maxFrameBytes;

/** Convenience for size assertions in tests. */
export function encodedByteLength(line: string): number {
  return Buffer.byteLength(line, 'utf8');
}
