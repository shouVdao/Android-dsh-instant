import { Buffer } from 'node:buffer';

import { PROTOCOL_VERSION } from './errors.js';
import { validateHostAuthFrame, formatAjvErrors } from './schemas.js';

/**
 * Startup and authentication handshake frames.
 *
 * Order (happy path): shell creates the private IPC channel -> host emits
 * `starting` -> shell generates a 256-bit CSPRNG credential and emits
 * `auth-credential` once -> host validates and registers `dsh-android-auth` ->
 * host emits `ready` -> shell injects the credential as an
 * `HttpOnly; SameSite=Strict` cookie and loads the loopback origin. Any failure
 * emits `fatal`; shutdown is shell -> host `shutdown`, host -> shell
 * `shutdown-complete`.
 */
export interface StartingFrame {
  readonly type: 'starting';
  readonly protocolVersion: typeof PROTOCOL_VERSION;
  readonly hostId?: string;
  readonly pid: number;
  readonly startedAt: string;
  readonly runtimeVersion?: string;
}

export interface AuthCredentialFrame {
  readonly type: 'auth-credential';
  readonly protocolVersion: typeof PROTOCOL_VERSION;
  /** Single-use CSPRNG credential. Never logged, never persisted. */
  readonly credential: string;
  readonly credentialId?: string;
  readonly expiresAt: string;
  readonly singleUse?: true;
}

export interface ReadyFrame {
  readonly type: 'ready';
  readonly protocolVersion: typeof PROTOCOL_VERSION;
  readonly host: '127.0.0.1';
  readonly port: number;
  readonly profile: string;
  readonly pid?: number;
  readonly capabilities?: readonly string[];
}

export type FatalCodeName =
  | 'RUNTIME_MISSING'
  | 'RUNTIME_INCOMPATIBLE'
  | 'PROFILE_LOAD_FAILED'
  | 'PORT_BIND_FAILED'
  | 'AUTH_FAILED'
  | 'IPC_BROKEN'
  | 'UNSUPPORTED_VERSION'
  | 'UNKNOWN';

export interface FatalFrame {
  readonly type: 'fatal';
  readonly protocolVersion: typeof PROTOCOL_VERSION;
  readonly code: FatalCodeName;
  readonly message: string;
  readonly exitCode?: number;
}

export interface ShutdownFrame {
  readonly type: 'shutdown';
  readonly protocolVersion: typeof PROTOCOL_VERSION;
  readonly reason?: 'user' | 'system' | 'upgrade' | 'broken-ipc';
  readonly graceMs?: number;
  readonly requestedBy?: 'shell' | 'system' | 'host';
}

export interface ShutdownCompleteFrame {
  readonly type: 'shutdown-complete';
  readonly protocolVersion: typeof PROTOCOL_VERSION;
  readonly exitCode: number;
  readonly clean?: boolean;
  readonly uptimeMs?: number;
}

export type HostAuthFrame =
  | StartingFrame
  | AuthCredentialFrame
  | ReadyFrame
  | FatalFrame
  | ShutdownFrame
  | ShutdownCompleteFrame;

export const HOST_AUTH_FRAME_TYPES = [
  'starting',
  'auth-credential',
  'ready',
  'fatal',
  'shutdown',
  'shutdown-complete',
] as const;

export type HostAuthFrameType = (typeof HOST_AUTH_FRAME_TYPES)[number];

export type HandshakeDirection = 'host->shell' | 'shell->host';

/** Which side is allowed to send each frame. Peers must reject frames sent the wrong way. */
export const HOST_AUTH_DIRECTIONS: Readonly<Record<HostAuthFrameType, HandshakeDirection>> = {
  starting: 'host->shell',
  'auth-credential': 'shell->host',
  ready: 'host->shell',
  fatal: 'host->shell',
  shutdown: 'shell->host',
  'shutdown-complete': 'host->shell',
};

/** 32 bytes of CSPRNG output encode to 43 base64url characters without padding. */
export const AUTH_CREDENTIAL_BYTES = 32;
export const AUTH_CREDENTIAL_MIN_LENGTH = 43;

export function isHostAuthFrameType(value: unknown): value is HostAuthFrameType {
  return typeof value === 'string' && (HOST_AUTH_FRAME_TYPES as readonly string[]).includes(value);
}

export interface HostAuthParseFailure {
  readonly ok: false;
  readonly error: {
    readonly code:
      | 'MALFORMED_FRAME'
      | 'FRAME_TOO_LARGE'
      | 'UNSUPPORTED_VERSION'
      | 'INVALID_FRAME';
    readonly message: string;
    /** Ajv error summary; empty for non-schema failures. */
    readonly details?: string;
  };
}

export interface HostAuthParseSuccess {
  readonly ok: true;
  readonly frame: HostAuthFrame;
}

export type HostAuthParseResult = HostAuthParseSuccess | HostAuthParseFailure;

export interface HostAuthParseOptions {
  readonly maxFrameBytes?: number;
}

/**
 * Parses one handshake frame against {@link HOST_AUTH_SCHEMA}. Never throws.
 */
export function parseHostAuthFrame(
  raw: string,
  options: HostAuthParseOptions = {},
): HostAuthParseResult {
  const maxFrameBytes = options.maxFrameBytes ?? 1_048_576;
  if (Buffer.byteLength(raw, 'utf8') > maxFrameBytes) {
    return { ok: false, error: { code: 'FRAME_TOO_LARGE', message: `frame exceeds ${String(maxFrameBytes)} bytes` } };
  }

  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { ok: false, error: { code: 'MALFORMED_FRAME', message: `frame is not valid JSON: ${detail}` } };
  }

  if (typeof decoded !== 'object' || decoded === null || Array.isArray(decoded)) {
    return { ok: false, error: { code: 'INVALID_FRAME', message: 'frame must be a JSON object' } };
  }

  const version = (decoded as Record<string, unknown>)['protocolVersion'];
  if (version !== PROTOCOL_VERSION) {
    return {
      ok: false,
      error: { code: 'UNSUPPORTED_VERSION', message: `unsupported protocolVersion: ${String(version)}` },
    };
  }

  if (!validateHostAuthFrame(decoded)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_FRAME',
        message: 'frame does not match the host auth schema',
        details: formatAjvErrors(validateHostAuthFrame.errors),
      },
    };
  }

  return { ok: true, frame: decoded };
}
