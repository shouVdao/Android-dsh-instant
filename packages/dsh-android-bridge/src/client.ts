/**
 * Request/response client for the private capability channel.
 *
 * Responsibilities kept deliberately in one place:
 * - monotonic request ids and a concurrency map;
 * - per-request timeout with timer cleanup;
 * - `AbortSignal` → `cancel` frame → `USER_CANCELLED` rejection;
 * - rejecting every pending request when the channel closes or the plugin
 *   unloads (never leaks a promise or a timer).
 *
 * @module @dsh-instant/dsh-android-bridge
 */

import { IPC_LIMITS, type JsonValue } from '@dsh-instant/android-protocol';

import { AndroidCapabilityError } from '@dsh-instant/dsh-android';

import {
  CAPABILITY_PROTOCOL_VERSION,
  capabilityErrorFromWire,
  encodeCapabilityFrame,
  parseCapabilityFrame,
  type CapabilityEventFrame,
  type CapabilityFrame,
  type CapabilityMethod,
  type CapabilityRequestFrame,
} from './frames.js';
import type { CapabilityTransport, CapabilityTransportFactory } from './transport.js';

export interface CapabilityClientOptions {
  readonly transport: CapabilityTransportFactory;
  readonly defaultTimeoutMs?: number;
  readonly maxTimeoutMs?: number;
  readonly maxFrameBytes?: number;
  /** Invoked for malformed/unknown inbound frames; messages contain no payload. */
  readonly onProtocolError?: (message: string) => void;
}

export interface CapabilityRequestOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

interface PendingRequest {
  resolve(value: JsonValue): void;
  reject(error: Error): void;
  readonly timer: ReturnType<typeof setTimeout>;
  /** Removes the abort listener; safe to call more than once. */
  detach(): void;
}

export class CapabilityClient {
  readonly #options: CapabilityClientOptions;
  readonly #maxFrameBytes: number;
  readonly #defaultTimeoutMs: number;
  readonly #maxTimeoutMs: number;
  readonly #pending = new Map<number, PendingRequest>();
  readonly #eventListeners = new Set<(event: CapabilityEventFrame) => void>();
  #nextId = 1;
  #transport: CapabilityTransport | undefined;
  #connecting: Promise<CapabilityTransport> | undefined;
  #connectAbort: AbortController | undefined;
  #disposed = false;

  constructor(options: CapabilityClientOptions) {
    this.#options = options;
    this.#maxFrameBytes = options.maxFrameBytes ?? IPC_LIMITS.maxFrameBytes;
    this.#defaultTimeoutMs = options.defaultTimeoutMs ?? IPC_LIMITS.defaultTimeoutMs;
    this.#maxTimeoutMs = options.maxTimeoutMs ?? IPC_LIMITS.maxTimeoutMs;
  }

  /** Connect eagerly (also called lazily by the first request). */
  async connect(signal?: AbortSignal): Promise<void> {
    await this.#ensureTransport(signal);
  }

  async request(
    method: CapabilityMethod,
    params: Record<string, unknown> | undefined,
    options: CapabilityRequestOptions = {},
  ): Promise<JsonValue> {
    if (this.#disposed) {
      throw new AndroidCapabilityError('UNAVAILABLE', 'android capability bridge is disposed', {
        retryable: false,
      });
    }
    const { signal } = options;
    throwIfAborted(signal);

    const timeoutMs = this.#resolveTimeout(options.timeoutMs);
    const transport = await this.#ensureTransport(signal);
    throwIfAborted(signal);
    if (this.#disposed) {
      throw new AndroidCapabilityError('UNAVAILABLE', 'android capability bridge is disposed');
    }

    const id = this.#nextId;
    this.#nextId += 1;

    return new Promise<JsonValue>((resolve, reject) => {
      let settled = false;
      const onAbort = (): void => {
        if (settled) return;
        this.#settle(id);
        this.#safeSend(transport, {
          kind: 'cancel',
          protocolVersion: CAPABILITY_PROTOCOL_VERSION,
          id,
          reason: 'aborted',
        });
        reject(
          new AndroidCapabilityError('USER_CANCELLED', `${method} was aborted`, {
            cause: signal?.reason,
          }),
        );
      };

      const timer = setTimeout(() => {
        if (settled) return;
        this.#settle(id);
        this.#safeSend(transport, {
          kind: 'cancel',
          protocolVersion: CAPABILITY_PROTOCOL_VERSION,
          id,
          reason: 'timeout',
        });
        reject(
          new AndroidCapabilityError('TIMEOUT', `${method} timed out after ${String(timeoutMs)} ms`, {
            retryable: true,
          }),
        );
      }, timeoutMs);

      const detach = (): void => {
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };

      this.#pending.set(id, {
        detach,
        timer,
        resolve: (value) => {
          detach();
          resolve(value);
        },
        reject: (error) => {
          detach();
          reject(error);
        },
      });

      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted === true) {
        onAbort();
        return;
      }

      const frame: CapabilityRequestFrame = {
        kind: 'request',
        protocolVersion: CAPABILITY_PROTOCOL_VERSION,
        id,
        method,
        ...(params === undefined ? {} : { params: params as JsonValue }),
        timeoutMs,
      };
      try {
        transport.send(encodeCapabilityFrame(frame, this.#maxFrameBytes));
      } catch (error) {
        this.#settle(id);
        if (error instanceof RangeError) {
          reject(
            new AndroidCapabilityError('PAYLOAD_TOO_LARGE', `${method} params exceed the frame budget`, {
              cause: error,
            }),
          );
        } else {
          reject(
            new AndroidCapabilityError('UNAVAILABLE', `${method} could not be sent: ${errorMessage(error)}`, {
              retryable: true,
              cause: error,
            }),
          );
        }
      }
    });
  }

  onEvent(listener: (event: CapabilityEventFrame) => void): () => void {
    this.#eventListeners.add(listener);
    return () => {
      this.#eventListeners.delete(listener);
    };
  }

  /** Remove a pending request from the map without resolving it. */
  #settle(id: number): void {
    const pending = this.#pending.get(id);
    if (pending === undefined) return;
    this.#pending.delete(id);
    pending.detach();
  }

  #resolveTimeout(requested: number | undefined): number {
    const value = requested ?? this.#defaultTimeoutMs;
    if (!Number.isInteger(value) || value < 1 || value > this.#maxTimeoutMs) {
      throw new RangeError(`timeoutMs must be an integer between 1 and ${String(this.#maxTimeoutMs)}`);
    }
    return value;
  }

  async #ensureTransport(signal?: AbortSignal): Promise<CapabilityTransport> {
    if (this.#disposed) {
      throw new AndroidCapabilityError('UNAVAILABLE', 'android capability bridge is disposed');
    }
    if (this.#transport !== undefined) return this.#transport;
    if (this.#connecting !== undefined) return await this.#connecting;

    const controller = new AbortController();
    this.#connectAbort = controller;
    const onOuterAbort = (): void => {
      controller.abort(signal?.reason);
    };
    signal?.addEventListener('abort', onOuterAbort, { once: true });

    this.#connecting = (async () => {
      try {
        const transport = await this.#options.transport.connect(controller.signal);
        if (this.#disposed) {
          transport.close();
          throw new AndroidCapabilityError('UNAVAILABLE', 'android capability bridge is disposed');
        }
        this.#transport = transport;
        transport.onLine((line) => {
          this.#handleLine(line);
        });
        transport.onClose((error) => {
          this.#handleClose(error);
        });
        return transport;
      } finally {
        this.#connecting = undefined;
        this.#connectAbort = undefined;
        signal?.removeEventListener('abort', onOuterAbort);
      }
    })();

    return await this.#connecting;
  }

  #handleLine(line: string): void {
    const result = parseCapabilityFrame(line, { maxFrameBytes: this.#maxFrameBytes });
    if (!result.ok) {
      this.#options.onProtocolError?.(`invalid capability frame: ${result.message}`);
      return;
    }
    const frame: CapabilityFrame = result.frame;
    switch (frame.kind) {
      case 'response': {
        const pending = this.#pending.get(frame.id);
        if (pending === undefined) return;
        this.#pending.delete(frame.id);
        pending.resolve(frame.result);
        return;
      }
      case 'error': {
        if (frame.id === null) {
          this.#options.onProtocolError?.(`capability protocol error: ${frame.error.code}`);
          return;
        }
        const pending = this.#pending.get(frame.id);
        if (pending === undefined) return;
        this.#pending.delete(frame.id);
        pending.reject(capabilityErrorFromWire(frame.error));
        return;
      }
      case 'event': {
        for (const listener of this.#eventListeners) {
          try {
            listener(frame);
          } catch {
            // Event subscribers must not break the channel.
          }
        }
        return;
      }
      case 'cancel':
      case 'request':
        return;
    }
  }

  #handleClose(error?: Error): void {
    this.#transport = undefined;
    const failure = new AndroidCapabilityError(
      'UNAVAILABLE',
      `android capability channel closed${error === undefined ? '' : `: ${error.message}`}`,
      { retryable: true, cause: error },
    );
    for (const [id, pending] of this.#pending) {
      this.#pending.delete(id);
      pending.reject(failure);
    }
  }

  #safeSend(transport: CapabilityTransport, frame: CapabilityFrame): void {
    try {
      transport.send(encodeCapabilityFrame(frame, this.#maxFrameBytes));
    } catch {
      // Best effort: the channel may already be gone; the request still settles.
    }
  }

  /** Reject everything pending, close the channel, drop listeners. */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#connectAbort?.abort();
    this.#connectAbort = undefined;
    const failure = new AndroidCapabilityError(
      'UNAVAILABLE',
      'android capability bridge unloaded',
      { retryable: true },
    );
    for (const [id, pending] of this.#pending) {
      this.#pending.delete(id);
      pending.reject(failure);
    }
    this.#eventListeners.clear();
    const transport = this.#transport;
    this.#transport = undefined;
    transport?.close();
  }

  get pendingCount(): number {
    return this.#pending.size;
  }
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) {
    throw new AndroidCapabilityError('USER_CANCELLED', 'request aborted before it was sent', {
      cause: signal.reason,
    });
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
