/**
 * Structured errors thrown by `ctx.remoteTransport` and transport providers.
 *
 * Error messages must never echo secrets (tokens, cookies, QR fragments,
 * passwords, or SSH private keys).
 *
 * @module @dsh-instant/dsh-remote-transport
 */

export const REMOTE_TRANSPORT_ERROR_CODES = [
  'INVALID_KIND',
  'DUPLICATE_PROVIDER',
  'UNKNOWN_TRANSPORT',
  'INVALID_ENDPOINT',
  'LOOPBACK_FORBIDDEN',
  'LOOPBACK_COLLISION',
  'LOOPBACK_POOL_EXHAUSTED',
  'SUBPATH_PROXY_FORBIDDEN',
  'OPEN_FAILED',
  'ABORTED',
] as const;

export type RemoteTransportErrorCode = (typeof REMOTE_TRANSPORT_ERROR_CODES)[number];

export class RemoteTransportError extends Error {
  readonly code: RemoteTransportErrorCode;

  constructor(code: RemoteTransportErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'RemoteTransportError';
    this.code = code;
  }
}
