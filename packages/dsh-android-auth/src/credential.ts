import { Buffer } from 'node:buffer';
import { timingSafeEqual } from 'node:crypto';

/** Cookie name used exclusively for the Android loopback WebView session. */
export const ANDROID_SESSION_COOKIE_NAME = 'dsh-android-session';

/** Required CSPRNG entropy size in bytes (256 bits). */
export const ANDROID_CREDENTIAL_BYTES = 32;

/** Exact base64url length (unpadded) for 32 random bytes. */
export const ANDROID_CREDENTIAL_LENGTH = 43;

const BASE64URL_CREDENTIAL_RE = /^[A-Za-z0-9_-]{43}$/u;

/**
 * Validates that `value` is a canonical unpadded base64url encoding of 32 bytes.
 * Never echoes the candidate value in errors.
 */
export function isValidAndroidCredential(value: unknown): value is string {
  if (typeof value !== 'string' || !BASE64URL_CREDENTIAL_RE.test(value)) {
    return false;
  }
  const decoded = Buffer.from(value, 'base64url');
  return decoded.length === ANDROID_CREDENTIAL_BYTES && decoded.toString('base64url') === value;
}

export type HeaderBag =
  | Headers
  | Readonly<Record<string, string | readonly string[] | undefined>>;

/**
 * Reads a single named cookie from an HTTP header bag.
 *
 * Returns `undefined` when the cookie is absent, empty, or appears more than once
 * (duplicate cookies with the same name are refused to prevent cookie smuggling).
 */
export function extractSingleCookieValue(
  headers: HeaderBag,
  cookieName: string = ANDROID_SESSION_COOKIE_NAME,
): string | undefined {
  let rawCookie: string | undefined;
  if (headers instanceof Headers) {
    rawCookie = headers.get('cookie') ?? undefined;
  } else {
    const candidate = headers['cookie'];
    if (typeof candidate === 'string') {
      rawCookie = candidate;
    } else if (Array.isArray(candidate)) {
      rawCookie = candidate.join('; ');
    }
  }
  if (typeof rawCookie !== 'string' || rawCookie.length === 0) {
    return undefined;
  }

  let matched: string | undefined;
  for (const segment of rawCookie.split(';')) {
    const separator = segment.indexOf('=');
    if (separator < 0) continue;
    const name = segment.slice(0, separator).trim();
    if (name !== cookieName) continue;
    if (matched !== undefined) {
      // Duplicate session cookie in the same request header is rejected fail-closed.
      return undefined;
    }
    matched = segment.slice(separator + 1).trim();
  }
  return matched !== undefined && matched.length > 0 ? matched : undefined;
}

/**
 * Compares a candidate credential string against the expected ASCII buffer in constant time.
 */
export function constantTimeVerifyCredential(candidate: string, expected: Buffer): boolean {
  if (!isValidAndroidCredential(candidate)) return false;
  const actual = Buffer.from(candidate, 'ascii');
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

/**
 * Normalizes a request URL pathname by iteratively percent-decoding (rejecting malformed
 * percent-escapes or NUL bytes) and resolving `.` / `..` segments.
 *
 * Returns `undefined` on malformed input (callers should treat as untrusted/protected).
 */
export function normalizeRequestPathname(rawUrl: string): string | undefined {
  let pathname: string;
  try {
    pathname = new URL(rawUrl, 'http://dsh.invalid').pathname;
  } catch {
    return undefined;
  }

  let decoded = pathname;
  for (let pass = 0; pass < 4; pass += 1) {
    if (decoded.includes('\u0000')) return undefined;
    if (!decoded.includes('%')) break;
    let next: string;
    try {
      next = decodeURIComponent(decoded);
    } catch {
      return undefined;
    }
    if (next === decoded) break;
    decoded = next;
  }
  if (decoded.includes('\u0000') || decoded.includes('%')) {
    // Reject NUL bytes or deeply nested percent-encoding tricks.
    if (decoded.includes('\u0000')) return undefined;
    if (/%[0-9a-fA-F]{2}/u.test(decoded)) return undefined;
  }

  const normalizedSlashes = decoded.replaceAll('\\', '/');
  const stack: string[] = [];
  for (const segment of normalizedSlashes.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      stack.pop();
      continue;
    }
    stack.push(segment);
  }
  return `/${stack.join('/')}`;
}

/**
 * Returns `true` when `rawUrl` targets `/plugins` or `/plugins/*` (either verbatim or after
 * full path normalization), or when the pathname is malformed (fail-closed).
 */
export function isProtectedPluginPath(rawUrl: string): boolean {
  let rawPathname: string;
  try {
    rawPathname = new URL(rawUrl, 'http://dsh.invalid').pathname;
  } catch {
    return true;
  }
  if (rawPathname === '/plugins' || rawPathname.startsWith('/plugins/')) {
    return true;
  }
  const normalized = normalizeRequestPathname(rawUrl);
  if (normalized === undefined) return true;
  return normalized === '/plugins' || normalized.startsWith('/plugins/');
}
