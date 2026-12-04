import { isForbiddenSecretKey } from './errors.js';
import { formatAjvErrors, validateHostRegistry } from './schemas.js';

/** Revision of the persisted host registry document (`schemaVersion`). */
export const HOST_REGISTRY_SCHEMA_VERSION = 1 as const;

/**
 * `127.0.1.0/24` excludes the network (`.0`) and broadcast (`.255`) addresses,
 * so two tunnel hosts can never share a loopback origin by accident.
 */
export const LOOPBACK_TUNNEL_IP_PATTERN =
  '^127\\.0\\.1\\.([1-9]|[1-9][0-9]|1[0-9][0-9]|2[0-4][0-9]|25[0-4])$';

export const LOOPBACK_TUNNEL_IP_REGEX = new RegExp(LOOPBACK_TUNNEL_IP_PATTERN);

/** Tunnel transports that bind a dedicated loopback address. */
export const LOOPBACK_BINDING_TRANSPORTS = ['ssh-tunnel'] as const;

export interface LocalHostEntry {
  readonly id: string;
  readonly name: string;
  readonly kind: 'local';
  readonly transportType: 'local';
  readonly origin?: string;
  readonly lastUsedAt?: string;
}

export interface DirectHostEntry {
  readonly id: string;
  readonly name: string;
  readonly kind: 'remote';
  readonly transportType: 'direct';
  readonly origin: string;
  readonly lastUsedAt?: string;
}

export interface SshTransportConfig {
  readonly sshHost: string;
  readonly sshPort: number;
  readonly sshUser: string;
  readonly identityRef?: string;
  readonly remotePort: number;
  readonly localPort?: number;
}

export interface SshTunnelHostEntry {
  readonly id: string;
  readonly name: string;
  readonly kind: 'remote';
  readonly transportType: 'ssh-tunnel';
  readonly loopbackIp: string;
  readonly remoteOrigin: string;
  readonly lastUsedAt?: string;
  readonly transport: SshTransportConfig;
}

/** Forward-compatible transport (relay, WebRTC, ...) contributed by a plugin. */
export interface CustomHostEntry {
  readonly id: string;
  readonly name: string;
  readonly kind: 'remote';
  readonly transportType: string;
  readonly origin?: string;
  readonly loopbackIp?: string;
  readonly lastUsedAt?: string;
  readonly transport: Readonly<Record<string, string | number | boolean | null>>;
}

export type HostEntry = LocalHostEntry | DirectHostEntry | SshTunnelHostEntry | CustomHostEntry;

export interface HostRegistry {
  readonly schemaVersion: typeof HOST_REGISTRY_SCHEMA_VERSION;
  readonly hosts: readonly HostEntry[];
  readonly updatedAt?: string;
}

export type RegistryIssueCode =
  | 'SCHEMA_INVALID'
  | 'DUPLICATE_HOST_ID'
  | 'DUPLICATE_LOOPBACK_IP'
  | 'INVALID_LOOPBACK_IP'
  | 'SECRET_MATERIAL';

export interface RegistryIssue {
  readonly code: RegistryIssueCode;
  readonly message: string;
  readonly hostId?: string;
}

export function isLoopbackTunnelIp(value: string): boolean {
  return LOOPBACK_TUNNEL_IP_REGEX.test(value);
}

/** Collects every property name that looks like credential material, as JSON paths. */
export function collectForbiddenSecretKeys(value: unknown, path = '$', depth = 0): string[] {
  if (depth > 8) return [];
  if (Array.isArray(value)) {
    return value.flatMap((item, index) => collectForbiddenSecretKeys(item, `${path}[${String(index)}]`, depth + 1));
  }
  if (typeof value !== 'object' || value === null) return [];

  const hits: string[] = [];
  for (const [key, child] of Object.entries(value)) {
    const childPath = `${path}.${key}`;
    if (isForbiddenSecretKey(key)) {
      hits.push(childPath);
      continue;
    }
    hits.push(...collectForbiddenSecretKeys(child, childPath, depth + 1));
  }
  return hits;
}

/**
 * Validates a registry against the JSON Schema and then applies the invariants a
 * schema cannot express: unique host ids, unique tunnel loopback addresses and a
 * deep scan for credential-shaped keys.
 */
export function findRegistryIssues(registry: unknown): RegistryIssue[] {
  const issues: RegistryIssue[] = [];

  if (!validateHostRegistry(registry)) {
    issues.push({
      code: 'SCHEMA_INVALID',
      message: formatAjvErrors(validateHostRegistry.errors),
    });
    return issues;
  }

  const seenIds = new Set<string>();
  const seenLoopback = new Map<string, string>();

  for (const host of registry.hosts) {
    if (seenIds.has(host.id)) {
      issues.push({ code: 'DUPLICATE_HOST_ID', message: `host id "${host.id}" is used twice`, hostId: host.id });
    }
    seenIds.add(host.id);

    const loopbackIp = 'loopbackIp' in host ? host.loopbackIp : undefined;
    if (loopbackIp !== undefined) {
      if (!isLoopbackTunnelIp(loopbackIp)) {
        issues.push({
          code: 'INVALID_LOOPBACK_IP',
          message: `loopbackIp "${loopbackIp}" is not a usable address in 127.0.1.0/24`,
          hostId: host.id,
        });
      }
      const owner = seenLoopback.get(loopbackIp);
      if (owner !== undefined && owner !== host.id) {
        issues.push({
          code: 'DUPLICATE_LOOPBACK_IP',
          message: `loopbackIp "${loopbackIp}" is already assigned to host "${owner}"`,
          hostId: host.id,
        });
      }
      seenLoopback.set(loopbackIp, host.id);
    }
  }

  for (const path of collectForbiddenSecretKeys(registry)) {
    issues.push({
      code: 'SECRET_MATERIAL',
      message: `credential-shaped property must not be persisted: ${path}`,
    });
  }

  return issues;
}

export interface HostRegistryParseFailure {
  readonly ok: false;
  readonly error: {
    readonly code: 'MALFORMED_FRAME' | 'INVALID_REGISTRY';
    readonly message: string;
    readonly issues?: readonly RegistryIssue[];
  };
}

export interface HostRegistryParseSuccess {
  readonly ok: true;
  readonly registry: HostRegistry;
}

export type HostRegistryParseResult = HostRegistryParseSuccess | HostRegistryParseFailure;

/** Parses a persisted registry document. Never throws. */
export function parseHostRegistry(raw: string): HostRegistryParseResult {
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { ok: false, error: { code: 'MALFORMED_FRAME', message: `registry is not valid JSON: ${detail}` } };
  }

  const issues = findRegistryIssues(decoded);
  if (issues.length > 0) {
    return {
      ok: false,
      error: {
        code: 'INVALID_REGISTRY',
        message: issues.map((issue) => issue.message).join('; '),
        issues,
      },
    };
  }

  return { ok: true, registry: decoded as HostRegistry };
}
