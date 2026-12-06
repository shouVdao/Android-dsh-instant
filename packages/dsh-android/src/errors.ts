/**
 * Stable error surface of the `ctx.android` capability seam.
 *
 * These codes are part of the public contract: plugins (and the Cordis host)
 * may branch on them, and the bridge maps every native failure onto exactly one
 * of them. Do not add platform-specific codes here.
 *
 * @module @dsh-instant/dsh-android
 */

/** Every failure the Android capability surface may report. */
export const ANDROID_CAPABILITY_ERROR_CODES = [
  'PERMISSION_DENIED',
  'USER_CANCELLED',
  'UNAVAILABLE',
  'TIMEOUT',
  'INVALID_URI',
  'PAYLOAD_TOO_LARGE',
] as const;

export type AndroidCapabilityErrorCode = (typeof ANDROID_CAPABILITY_ERROR_CODES)[number];

const CODE_SET: ReadonlySet<string> = new Set(ANDROID_CAPABILITY_ERROR_CODES);

/** True when `value` is one of {@link ANDROID_CAPABILITY_ERROR_CODES}. */
export function isAndroidCapabilityErrorCode(value: unknown): value is AndroidCapabilityErrorCode {
  return typeof value === 'string' && CODE_SET.has(value);
}

/** Wire shape carried over the private IPC channel (never contains secrets). */
export interface AndroidCapabilityWireError {
  readonly code: AndroidCapabilityErrorCode;
  readonly message: string;
  readonly retryable?: boolean;
  readonly data?: unknown;
}

export interface AndroidCapabilityErrorOptions {
  readonly retryable?: boolean;
  /** Small, non-sensitive diagnostic payload; never file contents or credentials. */
  readonly data?: unknown;
  readonly cause?: unknown;
}

/**
 * Error raised by every `ctx.android` method.
 *
 * `message` is safe to show to a model or log: it contains no credential, no
 * absolute URI supplied by an external app, and no file contents.
 */
export class AndroidCapabilityError extends Error {
  override readonly name = 'AndroidCapabilityError';
  readonly code: AndroidCapabilityErrorCode;
  readonly retryable: boolean;
  readonly data?: unknown;

  constructor(code: AndroidCapabilityErrorCode, message: string, options: AndroidCapabilityErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.code = code;
    this.retryable = options.retryable ?? false;
    if (options.data !== undefined) this.data = options.data;
  }

  /** Serialize for IPC / logs; omits `undefined` members for exact JSON. */
  toWire(): AndroidCapabilityWireError {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      ...(this.data === undefined ? {} : { data: this.data }),
    };
  }

  /**
   * Rebuild an error from a wire object.
   *
   * Unknown codes degrade to `UNAVAILABLE` instead of leaking platform strings
   * into the public type; the original message is kept as diagnostics.
   */
  static fromWire(wire: unknown): AndroidCapabilityError {
    const record = isRecord(wire) ? wire : {};
    const rawCode = record['code'];
    const code: AndroidCapabilityErrorCode = isAndroidCapabilityErrorCode(rawCode)
      ? rawCode
      : 'UNAVAILABLE';
    const message = typeof record['message'] === 'string' && record['message'].length > 0
      ? record['message']
      : 'Android capability request failed';
    return new AndroidCapabilityError(code, message, {
      ...(typeof record['retryable'] === 'boolean' ? { retryable: record['retryable'] } : {}),
      ...(record['data'] === undefined ? {} : { data: record['data'] }),
    });
  }
}

/** Structural check that survives duplicate package instances. */
export function isAndroidCapabilityError(value: unknown): value is AndroidCapabilityError {
  if (value instanceof AndroidCapabilityError) return true;
  if (!isRecord(value)) return false;
  return (
    value['name'] === 'AndroidCapabilityError'
    && isAndroidCapabilityErrorCode(value['code'])
    && typeof value['message'] === 'string'
  );
}

/** Normalize anything thrown by a provider into the public error type. */
export function toAndroidCapabilityError(value: unknown): AndroidCapabilityError {
  if (isAndroidCapabilityError(value)) return value;
  if (value instanceof Error) {
    return new AndroidCapabilityError('UNAVAILABLE', value.message, { cause: value });
  }
  return new AndroidCapabilityError('UNAVAILABLE', 'Android capability request failed', { cause: value });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
