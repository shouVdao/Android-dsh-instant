import { describe, expect, it } from 'vitest';

import {
  AUTH_CREDENTIAL_MIN_LENGTH,
  CAPABILITY_IPC_SCHEMA,
  HOST_AUTH_SCHEMA,
  HOSTS_SCHEMA,
  HOST_AUTH_FRAME_TYPES,
  IPC_LIMITS,
  LOOPBACK_TUNNEL_IP_PATTERN,
  METHOD_PATTERN,
  SCHEMA_FILES,
  UUID_V4_PATTERN,
  encodeIpcFrame,
  parseIpcFrame,
  validateCapabilityIpcFrame,
  validateHostAuthFrame,
  validateHostRegistry,
  type CapabilityIpcFrame,
} from '../src/index.js';

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('expected a JSON object');
  }
  return value as JsonRecord;
}

function defsOf(schema: unknown): JsonRecord {
  return asRecord(asRecord(schema)['$defs']);
}

function resolveDef(schema: unknown, ref: unknown): JsonRecord {
  const name = String(ref).split('/').pop() ?? '';
  return asRecord(defsOf(schema)[name]);
}

describe('schema documents', () => {
  it.each([
    ['host auth', SCHEMA_FILES.hostAuth, HOST_AUTH_SCHEMA],
    ['capability ipc', SCHEMA_FILES.capabilityIpc, CAPABILITY_IPC_SCHEMA],
    ['host registry', SCHEMA_FILES.hosts, HOSTS_SCHEMA],
  ])('%s is a draft 2020-12 document with a stable $id', (_label, file, schema) => {
    const document = asRecord(schema);
    expect(document['$schema']).toBe('https://json-schema.org/draft/2020-12/schema');
    expect(String(document['$id'])).toBe(`https://dsh-instant.dev/schema/${file}`);
  });

  it('every schema variant is reachable through oneOf', () => {
    expect(Array.isArray(HOST_AUTH_SCHEMA['oneOf'])).toBe(true);
    expect(Array.isArray(CAPABILITY_IPC_SCHEMA['oneOf'])).toBe(true);
    const hosts = asRecord(HOSTS_SCHEMA);
    expect(Array.isArray(asRecord(defsOf(hosts)['host'])['oneOf'])).toBe(true);
  });

  it('host-auth schema covers exactly the declared frame types', () => {
    const refs = HOST_AUTH_SCHEMA['oneOf'] as unknown[];
    const types = refs.map((ref) => resolveDef(HOST_AUTH_SCHEMA, asRecord(ref)['$ref'])['properties']);
    const values = types.map((properties) => asRecord(asRecord(properties)['type'])['const']);
    expect([...values].sort()).toEqual([...HOST_AUTH_FRAME_TYPES].sort());
  });

  it('capability-ipc schema covers the five frame kinds', () => {
    const kinds = (CAPABILITY_IPC_SCHEMA['oneOf'] as unknown[]).map(
      (ref) => asRecord(resolveDef(CAPABILITY_IPC_SCHEMA, asRecord(ref)['$ref'])['properties'])['kind'],
    );
    expect(kinds.map((kind) => asRecord(kind)['const']).sort()).toEqual(
      ['cancel', 'error', 'event', 'request', 'response'].sort(),
    );
  });
});

describe('shared constants match their schemas', () => {
  it('loopback tunnel pattern', () => {
    expect(asRecord(defsOf(HOSTS_SCHEMA)['loopbackIp'])['pattern']).toBe(LOOPBACK_TUNNEL_IP_PATTERN);
  });

  it('UUID v4 patterns', () => {
    const hosts = defsOf(HOSTS_SCHEMA);
    const hostIdVariants = asRecord(hosts['hostId'])['oneOf'] as unknown[];
    expect(asRecord(hostIdVariants[0])['pattern']).toBe(UUID_V4_PATTERN);

    const ipc = defsOf(CAPABILITY_IPC_SCHEMA);
    const idVariants = asRecord(ipc['id'])['oneOf'] as unknown[];
    expect(asRecord(idVariants[1])['pattern']).toBe(UUID_V4_PATTERN);
  });

  it('method pattern', () => {
    expect(asRecord(defsOf(CAPABILITY_IPC_SCHEMA)['method'])['pattern']).toBe(METHOD_PATTERN);
  });

  it('credential minimum length', () => {
    expect(asRecord(defsOf(HOST_AUTH_SCHEMA)['credential'])['minLength']).toBe(AUTH_CREDENTIAL_MIN_LENGTH);
  });

  it('frame budget is a positive, finite number of bytes', () => {
    expect(IPC_LIMITS.maxFrameBytes).toBeGreaterThan(0);
    expect(Number.isSafeInteger(IPC_LIMITS.maxFrameBytes)).toBe(true);
    expect(IPC_LIMITS.defaultTimeoutMs).toBeLessThanOrEqual(IPC_LIMITS.maxTimeoutMs);
  });
});

describe('TypeScript parser and JSON Schema agree', () => {
  const validFrames: CapabilityIpcFrame[] = [
    { kind: 'request', protocolVersion: 1, id: 1, method: 'host.info' },
    { kind: 'response', protocolVersion: 1, id: 1, result: { ok: true } },
    { kind: 'event', protocolVersion: 1, event: 'share.received', payload: null },
    { kind: 'cancel', protocolVersion: 1, id: 2 },
    { kind: 'error', protocolVersion: 1, id: null, error: { code: 'INTERNAL', message: 'boom' } },
  ];

  it.each(validFrames)('both accept %j', (frame) => {
    const parsed = parseIpcFrame(encodeIpcFrame(frame));
    expect(parsed.ok).toBe(true);
    expect(validateCapabilityIpcFrame(frame)).toBe(true);
  });

  it('both reject a frame with a non-contract method name', () => {
    const invalid = { kind: 'request', protocolVersion: 1, id: 1, method: 'Not A Method' } as unknown as CapabilityIpcFrame;
    const parsed = parseIpcFrame(encodeIpcFrame(invalid));
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error.code).toBe('INVALID_METHOD');
    expect(validateCapabilityIpcFrame(invalid)).toBe(false);
  });

  it('both reject an unknown frame kind', () => {
    const invalid = { kind: 'broadcast', protocolVersion: 1, id: 1 } as unknown as CapabilityIpcFrame;
    const parsed = parseIpcFrame(encodeIpcFrame(invalid));
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error.code).toBe('INVALID_KIND');
    expect(validateCapabilityIpcFrame(invalid)).toBe(false);
  });
});

describe('host auth schema accepts the shipped frame shapes', () => {
  it('validates every documented frame through Ajv', () => {
    const frames = [
      { type: 'starting', protocolVersion: 1, pid: 1, startedAt: '2026-12-04T12:00:00Z' },
      {
        type: 'auth-credential',
        protocolVersion: 1,
        credential: 'A'.repeat(AUTH_CREDENTIAL_MIN_LENGTH),
        expiresAt: '2026-12-04T12:00:00Z',
      },
      { type: 'ready', protocolVersion: 1, host: '127.0.0.1', port: 8787, profile: 'personal' },
      { type: 'fatal', protocolVersion: 1, code: 'AUTH_FAILED', message: 'bad credential' },
      { type: 'shutdown', protocolVersion: 1, reason: 'user' },
      { type: 'shutdown-complete', protocolVersion: 1, exitCode: 0 },
    ];
    for (const frame of frames) expect(validateHostAuthFrame(frame)).toBe(true);
  });
});
