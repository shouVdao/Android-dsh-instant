import type { CapabilityFrame } from '../src/frames.js';
import { encodeCapabilityFrame } from '../src/frames.js';
import type { CapabilityTransport } from '../src/transport.js';

/** Outgoing request frame shape (the bridge is the client side). */
export interface SentRequestFrame {
  readonly kind: 'request';
  readonly protocolVersion: 1;
  readonly id: number;
  readonly method: string;
  readonly params?: unknown;
  readonly timeoutMs?: number;
}

/** In-memory transport with manual, deterministic server side. */
export class FakeTransport implements CapabilityTransport {
  readonly sent: string[] = [];
  readonly #lineListeners = new Set<(line: string) => void>();
  readonly #closeListeners = new Set<(error?: Error) => void>();
  closed = false;
  #linesBeforeListener: string[] = [];

  onLine(listener: (line: string) => void): () => void {
    this.#lineListeners.add(listener);
    if (this.#linesBeforeListener.length > 0) {
      const buffered = this.#linesBeforeListener;
      this.#linesBeforeListener = [];
      for (const line of buffered) listener(line);
    }
    return () => {
      this.#lineListeners.delete(listener);
    };
  }

  onClose(listener: (error?: Error) => void): () => void {
    this.#closeListeners.add(listener);
    return () => {
      this.#closeListeners.delete(listener);
    };
  }

  send(line: string): void {
    if (this.closed) throw new Error('transport closed');
    this.sent.push(line);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const listener of this.#closeListeners) listener();
  }

  /** Simulate the Kotlin side closing the channel. */
  remoteClose(error?: Error): void {
    if (this.closed) return;
    this.closed = true;
    for (const listener of this.#closeListeners) listener(error);
  }

  /* ------------------------------ server helpers ------------------------------ */

  frames(): (CapabilityFrame | SentRequestFrame)[] {
    return this.sent.map((line) => JSON.parse(line) as CapabilityFrame | SentRequestFrame);
  }

  requests(): SentRequestFrame[] {
    return this.frames().filter((frame): frame is SentRequestFrame => frame.kind === 'request');
  }

  lastRequestId(): number {
    const requests = this.requests();
    const last = requests.at(-1);
    if (last === undefined) throw new Error('no request was sent');
    return last.id;
  }

  respond(id: number, result: unknown): void {
    const line = encodeCapabilityFrame({
      kind: 'response',
      protocolVersion: 1,
      id,
      result: result as never,
    });
    this.emitLine(line);
  }

  fail(id: number, code: string, message: string, retryable = false): void {
    const line = encodeCapabilityFrame({
      kind: 'error',
      protocolVersion: 1,
      id,
      error: { code: code as never, message, retryable },
    });
    this.emitLine(line);
  }

  emitEvent(event: string, payload?: unknown): void {
    const line = encodeCapabilityFrame({
      kind: 'event',
      protocolVersion: 1,
      event: event as never,
      ...(payload === undefined ? {} : { payload: payload as never }),
    });
    this.emitLine(line);
  }

  emitRaw(line: string): void {
    this.emitLine(line);
  }

  private emitLine(line: string): void {
    if (this.#lineListeners.size === 0) {
      this.#linesBeforeListener.push(line);
      return;
    }
    for (const listener of this.#lineListeners) listener(line);
  }
}

/** Factory that always returns the same transport (after optional async tick). */
export class FakeTransportFactory {
  readonly transport = new FakeTransport();
  connectCalls = 0;

  connect(_signal?: AbortSignal): Promise<CapabilityTransport> {
    this.connectCalls += 1;
    return Promise.resolve(this.transport);
  }
}
