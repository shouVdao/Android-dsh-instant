import { Buffer } from 'node:buffer';

import {
  PROTOCOL_VERSION,
  WIRE_ERROR_CODES,
  isForbiddenSecretKey,
  type IpcErrorCode,
  type WireErrorCode,
} from './errors.js';
import type { JsonValue } from './json.js';

/** Correlation id: positive integer from a monotonic counter, or a UUID v4. */
export type RequestId = number | string;

export interface IpcLimits {
  /** Hard cap for a single JSON-lines frame, newline excluded. */
  readonly maxFrameBytes: number;
  /** Default `timeoutMs` when a request omits one. */
  readonly defaultTimeoutMs: number;
  /** Upper bound a caller may request. */
  readonly maxTimeoutMs: number;
}

export const IPC_LIMITS: IpcLimits = {
  maxFrameBytes: 1_048_576,
  defaultTimeoutMs: 30_000,
  maxTimeoutMs: 300_000,
};

export const UUID_V4_PATTERN =
  '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$';

export const METHOD_PATTERN = '^[a-z][a-zA-Z0-9]*(\\.[a-z][a-zA-Z0-9]*)+$';

const UUID_V4 = new RegExp(UUID_V4_PATTERN);
const METHOD = new RegExp(METHOD_PATTERN);
const EVENT = METHOD;

export interface IpcRequestFrame {
  readonly kind: 'request';
  readonly protocolVersion: typeof PROTOCOL_VERSION;
  readonly id: RequestId;
  readonly method: string;
  readonly params?: JsonValue;
  readonly timeoutMs?: number;
}

export interface IpcResponseFrame {
  readonly kind: 'response';
  readonly protocolVersion: typeof PROTOCOL_VERSION;
  readonly id: RequestId;
  readonly result: JsonValue;
}

export interface IpcWireError {
  readonly code: WireErrorCode;
  readonly message: string;
  readonly retryable?: boolean;
  readonly data?: JsonValue;
}

export interface IpcErrorFrame {
  readonly kind: 'error';
  readonly protocolVersion: typeof PROTOCOL_VERSION;
  readonly id: RequestId | null;
  readonly error: IpcWireError;
}

export interface IpcEventFrame {
  readonly kind: 'event';
  readonly protocolVersion: typeof PROTOCOL_VERSION;
  readonly event: string;
  readonly payload?: JsonValue;
}

export interface IpcCancelFrame {
  readonly kind: 'cancel';
  readonly protocolVersion: typeof PROTOCOL_VERSION;
  readonly id: RequestId;
  readonly reason?: string;
}

export type CapabilityIpcFrame =
  | IpcRequestFrame
  | IpcResponseFrame
  | IpcErrorFrame
  | IpcEventFrame
  | IpcCancelFrame;

export type CapabilityIpcKind = CapabilityIpcFrame['kind'];

export const CAPABILITY_IPC_KINDS: readonly CapabilityIpcKind[] = [
  'request',
  'response',
  'error',
  'event',
  'cancel',
] as const;

export interface IpcParseFailure {
  readonly ok: false;
  readonly error: {
    readonly code: IpcErrorCode;
    readonly message: string;
    /** Present when the offending frame still carried a usable id. */
    readonly frameId?: RequestId;
  };
}

export interface IpcParseSuccess {
  readonly ok: true;
  readonly frame: CapabilityIpcFrame;
}

export type IpcParseResult = IpcParseSuccess | IpcParseFailure;

export interface IpcParseOptions {
  /** Overrides {@link IPC_LIMITS.maxFrameBytes}; useful for tests and for narrow pipes. */
  readonly maxFrameBytes?: number;
  /** When set, `method` must be one of these or the frame fails with UNKNOWN_METHOD. */
  readonly knownMethods?: ReadonlySet<string> | readonly string[];
  /** Methods answered by events only; they must not be sent as requests. */
  readonly eventOnlyMethods?: ReadonlySet<string> | readonly string[];
}

export function isUuidV4(value: string): boolean {
  return UUID_V4.test(value);
}

export function isValidRequestId(value: unknown): value is RequestId {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 1 && value <= Number.MAX_SAFE_INTEGER;
  }
  if (typeof value === 'string') {
    return UUID_V4.test(value);
  }
  return false;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(
  code: IpcErrorCode,
  message: string,
  frameId?: RequestId,
): IpcParseFailure {
  return frameId === undefined
    ? { ok: false, error: { code, message } }
    : { ok: false, error: { code, message, frameId } };
}

function ok(frame: CapabilityIpcFrame): IpcParseSuccess {
  return { ok: true, frame };
}

function toMethodSet(methods: ReadonlySet<string> | readonly string[] | undefined): ReadonlySet<string> | undefined {
  if (methods === undefined) return undefined;
  return methods instanceof Set ? methods : new Set(methods);
}

/**
 * Parses exactly one JSON-lines frame.
 *
 * Never throws: malformed JSON, oversized payloads, unknown methods, missing or
 * invalid ids and wrong protocol versions all come back as structured failures.
 */
export function parseIpcFrame(raw: string, options: IpcParseOptions = {}): IpcParseResult {
  const maxFrameBytes = options.maxFrameBytes ?? IPC_LIMITS.maxFrameBytes;
  if (typeof raw !== 'string') {
    return fail('INVALID_FIELD', 'frame must be a string');
  }
  if (Buffer.byteLength(raw, 'utf8') > maxFrameBytes) {
    return fail('FRAME_TOO_LARGE', `frame exceeds ${String(maxFrameBytes)} bytes`);
  }

  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return fail('MALFORMED_FRAME', `frame is not valid JSON: ${detail}`);
  }

  if (!isRecord(decoded)) {
    return fail('INVALID_ENVELOPE', 'frame must be a JSON object');
  }

  const kind = decoded['kind'];
  if (typeof kind !== 'string' || !(CAPABILITY_IPC_KINDS as readonly string[]).includes(kind)) {
    return fail('INVALID_KIND', `unknown frame kind: ${String(kind)}`);
  }

  const version = decoded['protocolVersion'];
  if (version !== PROTOCOL_VERSION) {
    return fail('UNSUPPORTED_VERSION', `unsupported protocolVersion: ${String(version)}`);
  }

  for (const key of Object.keys(decoded)) {
    if (isForbiddenSecretKey(key)) {
      return fail('INVALID_FIELD', `capability frames must not carry credential field "${key}"`);
    }
  }

  switch (kind) {
    case 'request':
      return parseRequest(decoded, options);
    case 'response':
      return parseResponse(decoded);
    case 'error':
      return parseErrorFrame(decoded);
    case 'event':
      return parseEvent(decoded);
    case 'cancel':
      return parseCancel(decoded);
    default:
      // Unreachable: the kind set is closed and checked above.
      return fail('INVALID_KIND', `unknown frame kind: ${kind}`);
  }
}

function readId(value: unknown): { readonly ok: true; readonly id: RequestId } | IpcParseFailure {
  if (value === undefined) {
    return fail('MISSING_ID', 'frame is missing the required "id" field');
  }
  if (!isValidRequestId(value)) {
    return fail('INVALID_ID', 'id must be a positive integer or a UUID v4');
  }
  return { ok: true, id: value };
}

function readTimeout(value: unknown): { readonly ok: true; readonly timeoutMs?: number } | IpcParseFailure {
  if (value === undefined) return { ok: true };
  if (
    typeof value !== 'number' ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > IPC_LIMITS.maxTimeoutMs
  ) {
    return fail('INVALID_TIMEOUT', `timeoutMs must be an integer between 1 and ${String(IPC_LIMITS.maxTimeoutMs)}`);
  }
  return { ok: true, timeoutMs: value };
}

function parseRequest(
  frame: Record<string, unknown>,
  options: IpcParseOptions,
): IpcParseResult {
  const idResult = readId(frame['id']);
  if (!idResult.ok) return idResult;

  const method = frame['method'];
  if (method === undefined) {
    return fail('MISSING_METHOD', 'request is missing the required "method" field', idResult.id);
  }
  if (typeof method !== 'string' || method.length < 3 || method.length > 96 || !METHOD.test(method)) {
    return fail('INVALID_METHOD', 'method must be a dotted lowerCamel name such as "notification.show"', idResult.id);
  }

  const known = toMethodSet(options.knownMethods);
  if (known !== undefined && !known.has(method)) {
    return fail('UNKNOWN_METHOD', `unknown method: ${method}`, idResult.id);
  }
  const eventOnly = toMethodSet(options.eventOnlyMethods);
  if (eventOnly?.has(method) === true) {
    return fail('UNKNOWN_METHOD', `method is event-only and cannot be requested: ${method}`, idResult.id);
  }

  const timeoutResult = readTimeout(frame['timeoutMs']);
  if (!timeoutResult.ok) return timeoutResult;

  const params = frame['params'];
  const result: IpcRequestFrame = {
    kind: 'request',
    protocolVersion: PROTOCOL_VERSION,
    id: idResult.id,
    method,
    ...(params === undefined ? {} : { params: params as JsonValue }),
    ...(timeoutResult.timeoutMs === undefined ? {} : { timeoutMs: timeoutResult.timeoutMs }),
  };
  return ok(result);
}

function parseResponse(frame: Record<string, unknown>): IpcParseResult {
  const idResult = readId(frame['id']);
  if (!idResult.ok) return idResult;
  if (!Object.hasOwn(frame, 'result')) {
    return fail('INVALID_FIELD', 'response is missing the required "result" field', idResult.id);
  }
  return ok({
    kind: 'response',
    protocolVersion: PROTOCOL_VERSION,
    id: idResult.id,
    result: frame['result'] as JsonValue,
  });
}

function parseErrorFrame(frame: Record<string, unknown>): IpcParseResult {
  const rawId = frame['id'];
  let id: RequestId | null;
  if (rawId === null) {
    id = null;
  } else {
    const idResult = readId(rawId);
    if (!idResult.ok) return idResult;
    id = idResult.id;
  }

  const error = frame['error'];
  if (!isRecord(error)) {
    return fail('INVALID_FIELD', 'error frame requires an "error" object', id ?? undefined);
  }
  const code = error['code'];
  if (typeof code !== 'string' || !(WIRE_ERROR_CODES as readonly string[]).includes(code)) {
    return fail('INVALID_FIELD', `error.code must be one of ${WIRE_ERROR_CODES.join(', ')}`, id ?? undefined);
  }
  const message = error['message'];
  if (typeof message !== 'string' || message.length < 1 || message.length > 500) {
    return fail('INVALID_FIELD', 'error.message must be a string of 1..500 characters', id ?? undefined);
  }
  const retryable = error['retryable'];
  if (retryable !== undefined && typeof retryable !== 'boolean') {
    return fail('INVALID_FIELD', 'error.retryable must be a boolean', id ?? undefined);
  }

  return ok({
    kind: 'error',
    protocolVersion: PROTOCOL_VERSION,
    id,
    error: {
      code: code as WireErrorCode,
      message,
      ...(retryable === undefined ? {} : { retryable }),
      ...(error['data'] === undefined ? {} : { data: error['data'] as JsonValue }),
    },
  });
}

function parseEvent(frame: Record<string, unknown>): IpcParseResult {
  const event = frame['event'];
  if (typeof event !== 'string' || event.length < 3 || event.length > 96 || !EVENT.test(event)) {
    return fail('INVALID_FIELD', 'event must be a dotted lowerCamel name such as "share.received"');
  }
  const payload = frame['payload'];
  return ok({
    kind: 'event',
    protocolVersion: PROTOCOL_VERSION,
    event,
    ...(payload === undefined ? {} : { payload: payload as JsonValue }),
  });
}

function parseCancel(frame: Record<string, unknown>): IpcParseResult {
  const idResult = readId(frame['id']);
  if (!idResult.ok) return idResult;
  const reason = frame['reason'];
  if (reason !== undefined && (typeof reason !== 'string' || reason.length < 1 || reason.length > 200)) {
    return fail('INVALID_FIELD', 'cancel.reason must be a string of 1..200 characters', idResult.id);
  }
  return ok({
    kind: 'cancel',
    protocolVersion: PROTOCOL_VERSION,
    id: idResult.id,
    ...(reason === undefined ? {} : { reason }),
  });
}

/**
 * Serializes one frame as a single JSON line.
 *
 * @throws RangeError when the encoded frame exceeds the frame budget; callers
 * must split large results into chunks instead of raising the budget silently.
 */
export function encodeIpcFrame(frame: CapabilityIpcFrame, maxFrameBytes: number = IPC_LIMITS.maxFrameBytes): string {
  const encoded = JSON.stringify(frame);
  const bytes = Buffer.byteLength(encoded, 'utf8');
  if (bytes > maxFrameBytes) {
    throw new RangeError(`encoded frame is ${String(bytes)} bytes, exceeding ${String(maxFrameBytes)}`);
  }
  return `${encoded}\n`;
}

/**
 * Incremental JSON-lines reader: feeds arbitrary chunks (including split UTF-8
 * sequences and split lines) and returns one result per complete frame.
 *
 * An oversized line is reported once as FRAME_TOO_LARGE, then its remainder is
 * discarded up to the next newline so the connection can resynchronize.
 */
export class JsonlFrameReader {
  readonly #options: IpcParseOptions;
  readonly #maxFrameBytes: number;
  #pending = '';
  #discarding = false;

  constructor(options: IpcParseOptions = {}) {
    this.#options = options;
    this.#maxFrameBytes = options.maxFrameBytes ?? IPC_LIMITS.maxFrameBytes;
  }

  push(chunk: string): IpcParseResult[] {
    const results: IpcParseResult[] = [];
    this.#pending += chunk;

    for (;;) {
      const newline = this.#pending.indexOf('\n');
      if (newline === -1) {
        if (!this.#discarding && Buffer.byteLength(this.#pending, 'utf8') > this.#maxFrameBytes) {
          this.#discarding = true;
          this.#pending = '';
          results.push(
            fail('FRAME_TOO_LARGE', `frame exceeds ${String(this.#maxFrameBytes)} bytes`),
          );
        }
        return results;
      }

      const line = this.#pending.slice(0, newline);
      this.#pending = this.#pending.slice(newline + 1);

      if (this.#discarding) {
        this.#discarding = false;
        continue;
      }

      const trimmed = line.endsWith('\r') ? line.slice(0, -1) : line;
      if (trimmed.trim().length === 0) continue;
      results.push(parseIpcFrame(trimmed, this.#options));
    }
  }

  /** Drops any half-read line, e.g. after the transport reconnected. */
  reset(): void {
    this.#pending = '';
    this.#discarding = false;
  }

  get pendingBytes(): number {
    return Buffer.byteLength(this.#pending, 'utf8');
  }
}

export type IdScheme = 'uuid' | 'sequence';

export type IdRegistration =
  | { readonly ok: true; readonly id: RequestId }
  | { readonly ok: false; readonly code: 'INVALID_ID' | 'DUPLICATE_ID' | 'OUT_OF_ORDER_ID'; readonly message: string };

/**
 * Enforces the id rules of the contract: UUID v4 ids must be unique per
 * connection, integer ids must be strictly increasing (monotonic counter).
 */
export class RequestIdGuard {
  readonly #scheme: IdScheme;
  readonly #seen = new Set<RequestId>();
  #lastSequence = 0;

  constructor(scheme: IdScheme = 'uuid') {
    this.#scheme = scheme;
  }

  register(id: unknown): IdRegistration {
    if (!isValidRequestId(id)) {
      return { ok: false, code: 'INVALID_ID', message: 'id must be a positive integer or a UUID v4' };
    }

    if (this.#scheme === 'sequence') {
      if (typeof id !== 'number') {
        return { ok: false, code: 'INVALID_ID', message: 'sequence ids must be positive integers' };
      }
      if (id <= this.#lastSequence) {
        return {
          ok: false,
          code: 'OUT_OF_ORDER_ID',
          message: `id ${String(id)} is not greater than the last id ${String(this.#lastSequence)}`,
        };
      }
      this.#lastSequence = id;
      this.#seen.add(id);
      return { ok: true, id };
    }

    if (this.#seen.has(id)) {
      return { ok: false, code: 'DUPLICATE_ID', message: `id ${String(id)} is already in flight` };
    }
    this.#seen.add(id);
    return { ok: true, id };
  }

  /** Marks a request as finished so a UUID may be reused only after this call. */
  release(id: RequestId): boolean {
    return this.#seen.delete(id);
  }

  has(id: RequestId): boolean {
    return this.#seen.has(id);
  }

  get inFlight(): number {
    return this.#seen.size;
  }
}
