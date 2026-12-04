/**
 * Wire constants and structured failure codes shared by the shell and the host.
 *
 * Parser-level codes (this file) are never sent over the wire: they are returned
 * to the caller that handed a raw frame to the parser, so a malformed frame can
 * never escape as an uncaught exception or as an ambiguous `undefined`.
 */

/** Contract revision for capability IPC and the host auth handshake. */
export const PROTOCOL_VERSION = 1 as const;

/** Revision of the persisted host registry document. */
export const SCHEMA_VERSION = 1 as const;

/** Codes returned by {@link parseIpcFrame} / {@link JsonlFrameReader}. */
export const IPC_ERROR_CODES = [
  'MALFORMED_FRAME',
  'FRAME_TOO_LARGE',
  'INVALID_ENVELOPE',
  'INVALID_KIND',
  'UNSUPPORTED_VERSION',
  'MISSING_ID',
  'INVALID_ID',
  'DUPLICATE_ID',
  'OUT_OF_ORDER_ID',
  'MISSING_METHOD',
  'INVALID_METHOD',
  'UNKNOWN_METHOD',
  'INVALID_TIMEOUT',
  'INVALID_FIELD',
] as const;

export type IpcErrorCode = (typeof IPC_ERROR_CODES)[number];

/** Wire-level error codes permitted inside an `error` frame. */
export const WIRE_ERROR_CODES = [
  'BAD_REQUEST',
  'UNKNOWN_METHOD',
  'TIMEOUT',
  'CANCELLED',
  'UNSUPPORTED',
  'PERMISSION_DENIED',
  'NOT_AVAILABLE',
  'INTERNAL',
] as const;

export type WireErrorCode = (typeof WIRE_ERROR_CODES)[number];

/** Fatal codes a host may report during the startup handshake. */
export const FATAL_CODES = [
  'RUNTIME_MISSING',
  'RUNTIME_INCOMPATIBLE',
  'PROFILE_LOAD_FAILED',
  'PORT_BIND_FAILED',
  'AUTH_FAILED',
  'IPC_BROKEN',
  'UNSUPPORTED_VERSION',
  'UNKNOWN',
] as const;

export type FatalCode = (typeof FATAL_CODES)[number];

/**
 * Property names that must never appear in capability frames or in the host
 * registry. Authentication material travels only in `auth-credential` frames.
 */
export const FORBIDDEN_SECRET_KEY_PATTERNS: readonly RegExp[] = [
  /token/i,
  /cookie/i,
  /secret/i,
  /password/i,
  /credential/i,
  /api[-_]?key/i,
  /authorization/i,
] as const;

/** True when a property name looks like it carries credential material. */
export function isForbiddenSecretKey(key: string): boolean {
  return FORBIDDEN_SECRET_KEY_PATTERNS.some((pattern) => pattern.test(key));
}
