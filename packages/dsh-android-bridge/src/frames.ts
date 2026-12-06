/**
 * JSON-lines frames for the private capability channel.
 *
 * The envelope deliberately mirrors the task-05 `capability-ipc` contract
 * (single-use ids, one response per request, separate cancel frames) so the
 * Kotlin host and the Node bridge share one mental model. It is *not* the
 * WebView bridge schema: error frames carry the public
 * `AndroidCapabilityErrorCode` set, which is narrower than the generic wire
 * error enum. That is why validation is hand-written here instead of reusing
 * `parseIpcFrame`; ids and the byte budget still come from
 * `@dsh-instant/android-protocol`.
 *
 * @module @dsh-instant/dsh-android-bridge
 */

import { Buffer } from 'node:buffer';

import { IPC_LIMITS, isValidRequestId, type JsonValue } from '@dsh-instant/android-protocol';

import {
  ANDROID_CAPABILITY_ERROR_CODES,
  AndroidCapabilityError,
  isAndroidCapabilityErrorCode,
  type AndroidCapabilityErrorCode,
} from '@dsh-instant/dsh-android';

/** Version of the capability channel, independent from the WebView schema. */
export const CAPABILITY_PROTOCOL_VERSION = 1 as const;

/** Methods the Kotlin host must implement. */
export const CAPABILITY_METHODS = {
  notificationsPost: 'notifications.post',
  notificationsCancel: 'notifications.cancel',
  filesPickDocument: 'files.pickDocument',
  filesPickDirectory: 'files.pickDirectory',
  cameraScanQr: 'camera.scanQr',
  clipboardReadText: 'clipboard.readText',
  clipboardWriteText: 'clipboard.writeText',
  hapticsImpact: 'haptics.impact',
  deviceInfo: 'device.info',
  hostsList: 'hosts.list',
  hostsSync: 'hosts.sync',
  hostsSwitchTo: 'hosts.switchTo',
  hostsNotifyTunnelState: 'hosts.notifyTunnelState',
  hostsSetProfileMode: 'hosts.setProfileMode',
  sshKeysList: 'sshKeys.list',
  sshKeysImport: 'sshKeys.importKey',
  sshKeysRead: 'sshKeys.readPrivateKey',
  sshKeysDelete: 'sshKeys.deleteKey',
} as const;

export type CapabilityMethod = (typeof CAPABILITY_METHODS)[keyof typeof CAPABILITY_METHODS];

/** Events the Kotlin host pushes to the bridge. */
export const CAPABILITY_EVENTS = {
  notificationClicked: 'notification.clicked',
  shareReceived: 'share.received',
  hostActivate: 'host.activate',
  networkChanged: 'network.changed',
} as const;

export type CapabilityEventName = (typeof CAPABILITY_EVENTS)[keyof typeof CAPABILITY_EVENTS];

export interface CapabilityRequestFrame {
  readonly kind: 'request';
  readonly protocolVersion: typeof CAPABILITY_PROTOCOL_VERSION;
  readonly id: number;
  readonly method: CapabilityMethod;
  readonly params?: JsonValue;
  readonly timeoutMs?: number;
}

export interface CapabilityResponseFrame {
  readonly kind: 'response';
  readonly protocolVersion: typeof CAPABILITY_PROTOCOL_VERSION;
  readonly id: number;
  readonly result: JsonValue;
}

export interface CapabilityErrorFrame {
  readonly kind: 'error';
  readonly protocolVersion: typeof CAPABILITY_PROTOCOL_VERSION;
  readonly id: number | null;
  readonly error: { readonly code: AndroidCapabilityErrorCode; readonly message: string; readonly retryable?: boolean };
}

export interface CapabilityEventFrame {
  readonly kind: 'event';
  readonly protocolVersion: typeof CAPABILITY_PROTOCOL_VERSION;
  readonly event: CapabilityEventName;
  readonly payload?: JsonValue;
}

export interface CapabilityCancelFrame {
  readonly kind: 'cancel';
  readonly protocolVersion: typeof CAPABILITY_PROTOCOL_VERSION;
  readonly id: number;
  readonly reason?: string;
}

export type CapabilityFrame =
  | CapabilityRequestFrame
  | CapabilityResponseFrame
  | CapabilityErrorFrame
  | CapabilityEventFrame
  | CapabilityCancelFrame;

export type CapabilityParseResult =
  | { readonly ok: true; readonly frame: CapabilityFrame }
  | { readonly ok: false; readonly message: string };

export interface CapabilityFrameParseOptions {
  readonly maxFrameBytes?: number;
}

const EVENT_PATTERN = /^[a-z][a-zA-Z0-9]*(\.[a-z][a-zA-Z0-9]*)+$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(message: string): CapabilityParseResult {
  return { ok: false, message };
}

/**
 * Parse exactly one frame; never throws.
 *
 * Response frames are not required to declare known methods because the caller
 * correlates them by id; unknown event names are ignored by the dispatcher but
 * still must be well-formed.
 */
export function parseCapabilityFrame(
  raw: string,
  options: CapabilityFrameParseOptions = {},
): CapabilityParseResult {
  const maxFrameBytes = options.maxFrameBytes ?? IPC_LIMITS.maxFrameBytes;
  if (typeof raw !== 'string') return fail('frame must be a string');
  if (Buffer.byteLength(raw, 'utf8') > maxFrameBytes) {
    return fail(`frame exceeds ${String(maxFrameBytes)} bytes`);
  }

  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    return fail('frame is not valid JSON');
  }
  if (!isRecord(decoded)) return fail('frame must be a JSON object');
  if (decoded['protocolVersion'] !== CAPABILITY_PROTOCOL_VERSION) {
    return fail(`unsupported protocolVersion: ${String(decoded['protocolVersion'])}`);
  }

  const kind = decoded['kind'];
  switch (kind) {
    case 'request': {
      if (decoded['method'] === undefined || typeof decoded['method'] !== 'string') {
        return fail('request requires a method');
      }
      return fail('the bridge never receives request frames; it is the client');
    }
    case 'response': {
      const id = readId(decoded['id']);
      if (id === undefined) return fail('response id must be a positive integer');
      if (!Object.hasOwn(decoded, 'result')) return fail('response requires a result');
      return { ok: true, frame: { kind: 'response', protocolVersion: 1, id, result: decoded['result'] as JsonValue } };
    }
    case 'error': {
      const rawId = decoded['id'];
      if (rawId !== null && readId(rawId) === undefined) {
        return fail('error id must be null or a positive integer');
      }
      const error = decoded['error'];
      if (!isRecord(error)) return fail('error frame requires an error object');
      const code = error['code'];
      if (!isAndroidCapabilityErrorCode(code)) {
        return fail(`error.code must be one of ${ANDROID_CAPABILITY_ERROR_CODES.join(', ')}`);
      }
      const message = error['message'];
      if (typeof message !== 'string' || message.length < 1 || message.length > 500) {
        return fail('error.message must be a string of 1..500 characters');
      }
      const retryable = error['retryable'];
      if (retryable !== undefined && typeof retryable !== 'boolean') {
        return fail('error.retryable must be a boolean');
      }
      return {
        ok: true,
        frame: {
          kind: 'error',
          protocolVersion: 1,
          id: rawId as number | null,
          error: { code, message, ...(retryable === undefined ? {} : { retryable }) },
        },
      };
    }
    case 'event': {
      const event = decoded['event'];
      if (typeof event !== 'string' || !EVENT_PATTERN.test(event)) {
        return fail('event must be a dotted lowerCamel name such as "share.received"');
      }
      if (!(Object.values(CAPABILITY_EVENTS) as string[]).includes(event)) {
        // Unknown events are forward-compatible; consumers ignore them.
      }
      return {
        ok: true,
        frame: {
          kind: 'event',
          protocolVersion: 1,
          event: event as CapabilityEventName,
          ...(decoded['payload'] === undefined ? {} : { payload: decoded['payload'] as JsonValue }),
        },
      };
    }
    case 'cancel': {
      const id = readId(decoded['id']);
      if (id === undefined) return fail('cancel id must be a positive integer');
      const reason = decoded['reason'];
      if (reason !== undefined && (typeof reason !== 'string' || reason.length < 1 || reason.length > 200)) {
        return fail('cancel.reason must be a string of 1..200 characters');
      }
      return {
        ok: true,
        frame: { kind: 'cancel', protocolVersion: 1, id, ...(reason === undefined ? {} : { reason }) },
      };
    }
    default:
      return fail(`unknown frame kind: ${String(kind)}`);
  }
}

function readId(value: unknown): number | undefined {
  return isValidRequestId(value) && typeof value === 'number' ? value : undefined;
}

/** Encode one frame as a JSON line; throws `RangeError` over the byte budget. */
export function encodeCapabilityFrame(
  frame: CapabilityFrame,
  maxFrameBytes: number = IPC_LIMITS.maxFrameBytes,
): string {
  const encoded = JSON.stringify(frame);
  const bytes = Buffer.byteLength(encoded, 'utf8');
  if (bytes > maxFrameBytes) {
    throw new RangeError(`encoded frame is ${String(bytes)} bytes, exceeding ${String(maxFrameBytes)}`);
  }
  return `${encoded}\n`;
}

/** Convert a wire error frame into the public error type. */
export function capabilityErrorFromWire(error: CapabilityErrorFrame['error']): AndroidCapabilityError {
  return AndroidCapabilityError.fromWire(error);
}

/**
 * Incremental line reader with an oversized-line guard.
 *
 * Reports each oversized line once through `onFrameTooLarge`, discards it up to
 * the next newline, and keeps subsequent frames parseable.
 */
export class FrameLineReader {
  readonly #maxFrameBytes: number;
  readonly #onFrameTooLarge: ((bytes: number) => void) | undefined;
  #pending = '';
  #discarding = false;

  constructor(maxFrameBytes: number = IPC_LIMITS.maxFrameBytes, onFrameTooLarge?: (bytes: number) => void) {
    this.#maxFrameBytes = maxFrameBytes;
    this.#onFrameTooLarge = onFrameTooLarge;
  }

  push(chunk: string): string[] {
    this.#pending += chunk;
    const lines: string[] = [];

    for (;;) {
      const newline = this.#pending.indexOf('\n');
      if (newline === -1) {
        if (!this.#discarding && Buffer.byteLength(this.#pending, 'utf8') > this.#maxFrameBytes) {
          this.#discarding = true;
          this.#pending = '';
          this.#onFrameTooLarge?.(this.#maxFrameBytes);
        }
        return lines;
      }

      const line = this.#pending.slice(0, newline);
      this.#pending = this.#pending.slice(newline + 1);
      if (this.#discarding) {
        this.#discarding = false;
        continue;
      }
      const trimmed = line.endsWith('\r') ? line.slice(0, -1) : line;
      if (trimmed.trim().length > 0) lines.push(trimmed);
    }
  }

  reset(): void {
    this.#pending = '';
    this.#discarding = false;
  }

  get pendingBytes(): number {
    return Buffer.byteLength(this.#pending, 'utf8');
  }
}
