/**
 * URL, QR-login, and token-link parser for remote hosts.
 *
 * Strictly enforces:
 * - Only `http://` and `https://` are allowed (rejects `file:`, `javascript:`,
 *   `content:`, `data:`, `blob:`, `intent:`, `ws:`, etc.).
 * - No userinfo (`user:pass@host`) is permitted.
 * - Unauthorized loopback (`127.0.0.1`, `127.*`, `localhost`, `::1`, `0.0.0.0`)
 *   is rejected for direct remote hosts.
 * - Persisted `origin` is ALWAYS bare `scheme://host[:port]` with path, query,
 *   and `#fragment` stripped — sensitive QR fragments (`?login=qr#<256bit>`)
 *   and `?token=...` values survive only in the ephemeral `oneShotNavigationUrl`
 *   and are never persisted or echoed in error messages.
 *
 * @module @dsh-instant/dsh-android-remote-hosts
 */

const SCHEME_WITH_AUTHORITY = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//;
const BARE_SCHEME = /^([A-Za-z][A-Za-z0-9+.-]*):/;
const HOST_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const IPV6_LITERAL = /^[0-9A-Fa-f:.]+$/;

const MAX_RAW_URL_LENGTH = 2048;
const MAX_ORIGIN_LENGTH = 255;
const MAX_NAME_LENGTH = 64;

export type DirectLoginMode = 'direct' | 'token' | 'qr';

export type ParsedRemoteUrlResult =
  | {
      readonly ok: true;
      /** Clean canonical `scheme://host[:port]` safe to persist in `hosts.json`. */
      readonly origin: string;
      /** Default user-facing label derived from the host authority. */
      readonly suggestedName: string;
      readonly mode: DirectLoginMode;
      /**
       * Ephemeral one-shot login URL (`?login=qr#<fragment>` or `?token=...`),
       * held in memory only and NEVER persisted or logged.
       */
      readonly oneShotNavigationUrl?: string;
    }
  | {
      readonly ok: false;
      /** Secret-free user-facing reason (never echoes raw input). */
      readonly reason: string;
    };

/** Parse a user-entered URL, pasted login link, or scanned QR payload. */
export function parseRemoteHostUrl(raw: string): ParsedRemoteUrlResult {
  if (typeof raw !== 'string') {
    return { ok: false, reason: 'Host URL must be a string' };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: 'Enter a host address, for example http://192.168.1.20:3080' };
  }
  if (trimmed.length > MAX_RAW_URL_LENGTH) {
    return { ok: false, reason: 'Host address is too long' };
  }
  if (/[\r\n\t\0]/.test(trimmed)) {
    return { ok: false, reason: 'Host address contains control characters' };
  }

  let candidate: string;
  if (SCHEME_WITH_AUTHORITY.test(trimmed)) {
    candidate = trimmed;
  } else {
    const bare = BARE_SCHEME.exec(trimmed)?.[1]?.toLowerCase();
    if (bare !== undefined && bare !== 'http' && bare !== 'https') {
      return { ok: false, reason: 'Only http:// and https:// addresses are supported' };
    }
    candidate = `http://${trimmed}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return { ok: false, reason: 'Invalid URL format' };
  }

  const scheme = parsed.protocol.toLowerCase();
  if (scheme !== 'http:' && scheme !== 'https:') {
    return { ok: false, reason: 'Only http:// and https:// addresses are supported' };
  }
  if (parsed.username !== '' || parsed.password !== '' || hasAuthorityAtSign(candidate)) {
    return { ok: false, reason: 'Username or password is not allowed in host URLs' };
  }

  const host = normalizeHost(parsed.hostname);
  if (host === undefined) {
    return { ok: false, reason: 'URL does not contain a valid host name' };
  }
  if (isDisallowedDirectHost(host)) {
    return {
      ok: false,
      reason: 'Loopback and wildcard addresses are reserved; use a LAN/public address or SSH tunnel instead',
    };
  }

  const defaultPort = scheme === 'https:' ? 443 : 80;
  const port = parsed.port === '' ? defaultPort : Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, reason: 'Port must be between 1 and 65535' };
  }

  const renderedHost = host.includes(':') ? `[${host}]` : host;
  const origin = port === defaultPort
    ? `${scheme}//${renderedHost}`
    : `${scheme}//${renderedHost}:${String(port)}`;

  if (origin.length > MAX_ORIGIN_LENGTH) {
    return { ok: false, reason: 'Host origin exceeds maximum length' };
  }

  const suggestedName = origin.slice(scheme.length + 2).slice(0, MAX_NAME_LENGTH);

  // Detect upstream `?login=qr#<256bit>` and `?token=<tok>` links.
  const loginParam = parsed.searchParams.get('login');
  const tokenParam = parsed.searchParams.get('token');
  const rawHash = parsed.hash.startsWith('#') ? parsed.hash.slice(1) : '';

  if (loginParam === 'qr') {
    if (rawHash.length < 16 || /\s/.test(rawHash)) {
      return { ok: false, reason: 'QR login link is missing a valid credential fragment' };
    }
    return {
      ok: true,
      origin,
      suggestedName,
      mode: 'qr',
      oneShotNavigationUrl: `${origin}/?login=qr#${rawHash}`,
    };
  }

  if (tokenParam !== null && tokenParam.length > 0) {
    return {
      ok: true,
      origin,
      suggestedName,
      mode: 'token',
      oneShotNavigationUrl: `${origin}/?token=${encodeURIComponent(tokenParam)}`,
    };
  }

  return {
    ok: true,
    origin,
    suggestedName,
    mode: 'direct',
  };
}

/**
 * Parse a QR payload scanned via `ctx.android.camera.scanQr()`.
 * Supports upstream `?login=qr#<256bit>`, `?token=…`, or a clean `http(s)://` origin.
 */
export function parseQrLoginUrl(raw: string): ParsedRemoteUrlResult {
  const result = parseRemoteHostUrl(raw);
  if (!result.ok) return result;
  return result;
}

/** Validate a bare canonical `http(s)://host[:port]` origin for direct remote hosts. */
export function validateDirectOrigin(value: string): string | undefined {
  const parsed = parseRemoteHostUrl(value);
  if (!parsed.ok) return undefined;
  if (parsed.mode !== 'direct') return undefined;
  return parsed.origin;
}

/** Produce a deterministic schema-valid slug id (`^[a-z][a-z0-9-]{2,31}$`). */
export function seedHostId(input: string, existingIds: ReadonlySet<string> = new Set()): string {
  const withoutScheme = input.replace(/^https?:\/\//i, '').toLowerCase();
  const slug = withoutScheme
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const prefixed = /^[a-z]/.test(slug) ? slug : `h-${slug || 'host'}`;
  let base = prefixed.slice(0, 32).replace(/-+$/g, '');
  if (base.length < 3) base = `host-${base || 'x'}`;

  if (!existingIds.has(base)) return base;
  for (let suffix = 2; suffix < 10_000; suffix += 1) {
    const suffixText = `-${String(suffix)}`;
    const candidate = `${base.slice(0, 32 - suffixText.length).replace(/-+$/g, '')}${suffixText}`;
    if (!existingIds.has(candidate)) return candidate;
  }
  return `h-${String(Date.now()).slice(-10)}`;
}

function hasAuthorityAtSign(rawUrl: string): boolean {
  const schemeEnd = rawUrl.indexOf('://');
  if (schemeEnd === -1) return false;
  const afterScheme = rawUrl.slice(schemeEnd + 3);
  const authorityEnd = afterScheme.search(/[/?#]/);
  const authority = authorityEnd === -1 ? afterScheme : afterScheme.slice(0, authorityEnd);
  return authority.includes('@');
}

function normalizeHost(rawHost: string): string | undefined {
  if (rawHost.length === 0) return undefined;
  const unbracketed = rawHost.replace(/^\[|\]$/g, '');
  if (unbracketed.includes('%')) return undefined;
  const lower = unbracketed.toLowerCase().replace(/\.$/, '');
  if (lower.length === 0 || lower.length > 253) return undefined;
  if (lower === '*' || lower === '0.0.0.0') return undefined;
  if (lower.includes(':')) {
    if (!IPV6_LITERAL.test(lower)) return undefined;
    const colonCount = lower.split(':').length - 1;
    if (colonCount < 2) return undefined;
    return lower;
  }
  const labels = lower.split('.');
  if (labels.some((label) => !HOST_LABEL.test(label))) return undefined;
  return lower;
}

function isDisallowedDirectHost(host: string): boolean {
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host === '::' || host === '::1' || host === '0:0:0:0:0:0:0:1') return true;
  if (host === '0.0.0.0') return true;
  if (host.startsWith('127.')) return true;
  return false;
}
