import { describe, expect, it } from 'vitest';

import {
  LOOPBACK_TUNNEL_IP_PATTERN,
  collectForbiddenSecretKeys,
  findRegistryIssues,
  isLoopbackTunnelIp,
  parseHostRegistry,
  validateHostRegistry,
  type HostRegistryParseResult,
} from '../src/index.js';

const localHost = {
  id: 'phone-local',
  name: 'Pixel 9',
  kind: 'local',
  transportType: 'local',
  origin: 'http://127.0.0.1:8787',
} as const;

const directHost = {
  id: 'laptop-direct',
  name: 'Laptop',
  kind: 'remote',
  transportType: 'direct',
  origin: 'http://laptop.local:8787',
} as const;

const tunnelHost = {
  id: 'desk-ssh',
  name: 'Desktop via SSH',
  kind: 'remote',
  transportType: 'ssh-tunnel',
  loopbackIp: '127.0.1.7',
  remoteOrigin: 'http://127.0.0.1:8787',
  transport: { sshHost: 'desk.local', sshPort: 22, sshUser: 'dev', remotePort: 8787 },
} as const;

const customHost = {
  id: 'relay-eu',
  name: 'Relay EU',
  kind: 'remote',
  transportType: 'relay',
  transport: { region: 'eu-west', tls: true },
} as const;

function registryWith(hosts: readonly unknown[]): string {
  return JSON.stringify({ schemaVersion: 1, hosts });
}

function expectRejected(result: HostRegistryParseResult): void {
  expect(result.ok).toBe(false);
  if (!result.ok) {
    expect(result.error.code).toBe('INVALID_REGISTRY');
    expect(result.error.issues?.length ?? 0).toBeGreaterThan(0);
  }
}

describe('parseHostRegistry: valid registries', () => {
  it('accepts the built-in transports and a plugin transport', () => {
    const result = parseHostRegistry(registryWith([localHost, directHost, tunnelHost, customHost]));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.registry.hosts).toHaveLength(4);
  });

  it('accepts an empty registry', () => {
    expect(parseHostRegistry(registryWith([])).ok).toBe(true);
  });

  it('accepts optional timestamps', () => {
    const result = parseHostRegistry(
      JSON.stringify({
        schemaVersion: 1,
        updatedAt: '2026-12-04T12:00:00.000Z',
        hosts: [{ ...localHost, lastUsedAt: '2026-12-04T11:00:00Z' }],
      }),
    );
    expect(result.ok).toBe(true);
  });
});

describe('parseHostRegistry: schema rejections', () => {
  it('rejects malformed JSON', () => {
    const result = parseHostRegistry('{nope');
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('MALFORMED_FRAME');
  });

  it('rejects unknown registry revisions', () => {
    expectRejected(parseHostRegistry(JSON.stringify({ schemaVersion: 2, hosts: [] })));
  });

  it('rejects unknown top-level properties', () => {
    expectRejected(parseHostRegistry(JSON.stringify({ schemaVersion: 1, hosts: [], extra: true })));
  });

  it.each(['127.0.0.1', '127.0.1.0', '127.0.1.255', '10.0.0.4', '127.0.2.3', 'localhost'])(
    'rejects illegal tunnel loopbackIp %p',
    (loopbackIp) => {
      const result = parseHostRegistry(registryWith([{ ...tunnelHost, loopbackIp }]));
      expectRejected(result);
      if (!result.ok) {
        expect(result.error.issues?.[0]?.message ?? '').toContain('loopbackIp');
      }
    },
  );

  it('rejects a direct host without an origin', () => {
    const { origin: _origin, ...withoutOrigin } = directHost;
    expectRejected(parseHostRegistry(registryWith([withoutOrigin])));
  });

  it('rejects an ssh-tunnel host without its transport block', () => {
    const { transport: _transport, ...withoutTransport } = tunnelHost;
    expectRejected(parseHostRegistry(registryWith([withoutTransport])));
  });

  it('rejects origins with userinfo or a path', () => {
    expectRejected(
      parseHostRegistry(registryWith([{ ...directHost, origin: 'http://user:pass@laptop.local:8787' }])),
    );
    expectRejected(parseHostRegistry(registryWith([{ ...directHost, origin: 'http://laptop.local:8787/api' }])));
  });

  it('rejects a local host pointing at a non-loopback origin', () => {
    expectRejected(parseHostRegistry(registryWith([{ ...localHost, origin: 'http://example.com:8787' }])));
  });

  it('rejects custom transports that reuse a built-in transport id', () => {
    expectRejected(parseHostRegistry(registryWith([{ ...customHost, transportType: 'direct' }])));
  });

  it('rejects a custom host without transport metadata', () => {
    expectRejected(parseHostRegistry(registryWith([{ ...customHost, transport: {} }])));
  });

  it('rejects a plaintext token at host level', () => {
    expectRejected(parseHostRegistry(registryWith([{ ...directHost, token: 'abc' }])));
  });

  it('rejects a plaintext cookie at registry level', () => {
    expectRejected(parseHostRegistry(JSON.stringify({ schemaVersion: 1, hosts: [], cookie: 'sid=1' })));
  });

  it('rejects credential-shaped keys nested in transport metadata', () => {
    expectRejected(
      parseHostRegistry(
        registryWith([{ ...customHost, transport: { region: 'eu-west', authToken: 'abc' } }]),
      ),
    );
  });
});

describe('findRegistryIssues: semantic invariants', () => {
  it('reports duplicate host ids', () => {
    const issues = findRegistryIssues(JSON.parse(registryWith([directHost, directHost])) as unknown);
    expect(issues.map((issue) => issue.code)).toContain('DUPLICATE_HOST_ID');
  });

  it('reports duplicate tunnel loopback addresses', () => {
    const other = { ...tunnelHost, id: 'desk-ssh-2', loopbackIp: '127.0.1.7' };
    const issues = findRegistryIssues(JSON.parse(registryWith([tunnelHost, other])) as unknown);
    expect(issues.map((issue) => issue.code)).toContain('DUPLICATE_LOOPBACK_IP');
  });

  it('accepts distinct adjacent loopback addresses', () => {
    const other = { ...tunnelHost, id: 'desk-ssh-2', loopbackIp: '127.0.1.8' };
    expect(findRegistryIssues(JSON.parse(registryWith([tunnelHost, other])) as unknown)).toEqual([]);
  });

  it('reports credential material as JSON paths', () => {
    const issues = findRegistryIssues(
      JSON.parse(
        JSON.stringify({
          schemaVersion: 1,
          hosts: [{ ...customHost, transport: { region: 'eu-west', apiToken: 'secret' } }],
        }),
      ) as unknown,
    );
    expect(issues.some((issue) => issue.code === 'SCHEMA_INVALID' || issue.code === 'SECRET_MATERIAL')).toBe(true);
  });
});

describe('collectForbiddenSecretKeys', () => {
  it('walks arrays and nested objects', () => {
    const hits = collectForbiddenSecretKeys({
      hosts: [{ transport: { apiKey: 'x', nested: { cookie: 'y' } } }],
    });
    expect(hits).toEqual(['$.hosts[0].transport.apiKey', '$.hosts[0].transport.nested.cookie']);
  });

  it('returns no hits for clean metadata', () => {
    expect(collectForbiddenSecretKeys({ hosts: [{ name: 'ok', origin: 'http://host:1' }] })).toEqual([]);
  });
});

describe('isLoopbackTunnelIp', () => {
  it('accepts 127.0.1.1..127.0.1.254', () => {
    expect(isLoopbackTunnelIp('127.0.1.1')).toBe(true);
    expect(isLoopbackTunnelIp('127.0.1.254')).toBe(true);
  });

  it('rejects network, broadcast, 127.0.0.1 and other ranges', () => {
    for (const value of ['127.0.1.0', '127.0.1.255', '127.0.0.1', '127.0.2.1', '192.168.0.1']) {
      expect(isLoopbackTunnelIp(value)).toBe(false);
    }
  });

  it('exposes the same pattern the JSON Schema uses', () => {
    expect(LOOPBACK_TUNNEL_IP_PATTERN.startsWith('^127\\.0\\.1\\.')).toBe(true);
  });
});

describe('validator wiring', () => {
  it('validates the same document through the compiled Ajv validator', () => {
    expect(validateHostRegistry(JSON.parse(registryWith([localHost])) as unknown)).toBe(true);
    expect(validateHostRegistry({ schemaVersion: 1, hosts: [{ id: 'X' }] })).toBe(false);
  });
});
