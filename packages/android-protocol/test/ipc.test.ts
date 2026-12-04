import { describe, expect, it } from 'vitest';

import {
  IPC_LIMITS,
  JsonlFrameReader,
  RequestIdGuard,
  encodeIpcFrame,
  isUuidV4,
  isValidRequestId,
  parseIpcFrame,
  type CapabilityIpcFrame,
  type IpcParseResult,
} from '../src/index.js';

const UUID_V4 = '3f2b9c1e-8f4a-4c2d-9e7b-1a2b3c4d5e6f';

function expectFailure(result: IpcParseResult, code: string): void {
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.error.code).toBe(code);
}

function expectSuccess(result: IpcParseResult): CapabilityIpcFrame {
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(`expected success, got ${result.error.code}: ${result.error.message}`);
  return result.frame;
}

describe('parseIpcFrame: accepted frames', () => {
  it('accepts a minimal request without optional fields', () => {
    const frame = expectSuccess(
      parseIpcFrame('{"kind":"request","protocolVersion":1,"id":1,"method":"notification.show"}'),
    );
    expect(frame).toEqual({ kind: 'request', protocolVersion: 1, id: 1, method: 'notification.show' });
  });

  it('accepts a request with a UUID id, params and timeoutMs', () => {
    const frame = expectSuccess(
      parseIpcFrame(
        JSON.stringify({
          kind: 'request',
          protocolVersion: 1,
          id: UUID_V4,
          method: 'saf.pickDirectory',
          params: { mode: 'read' },
          timeoutMs: 5000,
        }),
      ),
    );
    expect(frame).toMatchObject({ kind: 'request', id: UUID_V4, method: 'saf.pickDirectory', timeoutMs: 5000 });
  });

  it('accepts a response carrying a null result', () => {
    const frame = expectSuccess(
      parseIpcFrame(JSON.stringify({ kind: 'response', protocolVersion: 1, id: 7, result: null })),
    );
    expect(frame).toMatchObject({ kind: 'response', id: 7, result: null });
  });

  it('accepts an error frame with id null and retryable flag', () => {
    const frame = expectSuccess(
      parseIpcFrame(
        JSON.stringify({
          kind: 'error',
          protocolVersion: 1,
          id: null,
          error: { code: 'TIMEOUT', message: 'deadline exceeded', retryable: true },
        }),
      ),
    );
    expect(frame).toMatchObject({ kind: 'error', id: null, error: { code: 'TIMEOUT', retryable: true } });
  });

  it('accepts an event frame with payload', () => {
    const frame = expectSuccess(
      parseIpcFrame(
        JSON.stringify({ kind: 'event', protocolVersion: 1, event: 'share.received', payload: { files: 2 } }),
      ),
    );
    expect(frame).toMatchObject({ kind: 'event', event: 'share.received', payload: { files: 2 } });
  });

  it('accepts a cancel frame with a reason', () => {
    const frame = expectSuccess(
      parseIpcFrame(JSON.stringify({ kind: 'cancel', protocolVersion: 1, id: 9, reason: 'user navigated away' })),
    );
    expect(frame).toMatchObject({ kind: 'cancel', id: 9, reason: 'user navigated away' });
  });
});

describe('parseIpcFrame: structured rejections', () => {
  it('rejects malformed JSON', () => {
    expectFailure(parseIpcFrame('{"kind":'), 'MALFORMED_FRAME');
  });

  it('rejects non-object payloads', () => {
    expectFailure(parseIpcFrame('[]'), 'INVALID_ENVELOPE');
    expectFailure(parseIpcFrame('null'), 'INVALID_ENVELOPE');
    expectFailure(parseIpcFrame('"request"'), 'INVALID_ENVELOPE');
  });

  it('rejects frames whose size exceeds the budget', () => {
    expectFailure(parseIpcFrame('x'.repeat(64), { maxFrameBytes: 32 }), 'FRAME_TOO_LARGE');
  });

  it('rejects unknown kinds', () => {
    expectFailure(parseIpcFrame('{"kind":"broadcast","protocolVersion":1,"id":1}'), 'INVALID_KIND');
  });

  it('rejects unsupported protocol versions', () => {
    expectFailure(parseIpcFrame('{"kind":"request","protocolVersion":2,"id":1,"method":"a.b"}'), 'UNSUPPORTED_VERSION');
  });

  it('rejects frames missing an id', () => {
    expectFailure(
      parseIpcFrame(JSON.stringify({ kind: 'request', protocolVersion: 1, method: 'host.info' })),
      'MISSING_ID',
    );
  });

  it.each([0, -1, 1.5, 'not-a-uuid', '3F2B9C1E-8F4A-4C2D-9E7B-1A2B3C4D5E6F'])(
    'rejects invalid id %p',
    (id) => {
      expectFailure(
        parseIpcFrame(JSON.stringify({ kind: 'request', protocolVersion: 1, id, method: 'host.info' })),
        'INVALID_ID',
      );
    },
  );

  it('rejects requests missing a method', () => {
    expectFailure(parseIpcFrame('{"kind":"request","protocolVersion":1,"id":1}'), 'MISSING_METHOD');
  });

  it.each(['a', 'NoDot', 'pascal.Case', 'trailing.'])('rejects malformed method %p', (method) => {
    expectFailure(
      parseIpcFrame(JSON.stringify({ kind: 'request', protocolVersion: 1, id: 1, method })),
      'INVALID_METHOD',
    );
  });

  it('rejects methods outside the known-method allowlist', () => {
    const raw = JSON.stringify({ kind: 'request', protocolVersion: 1, id: 1, method: 'shell.exec' });
    expectFailure(parseIpcFrame(raw, { knownMethods: new Set(['host.info']) }), 'UNKNOWN_METHOD');
  });

  it('rejects event-only methods sent as requests', () => {
    const raw = JSON.stringify({ kind: 'request', protocolVersion: 1, id: 1, method: 'share.received' });
    expectFailure(parseIpcFrame(raw, { eventOnlyMethods: ['share.received'] }), 'UNKNOWN_METHOD');
  });

  it.each([0, -5, 1.5, IPC_LIMITS.maxTimeoutMs + 1])('rejects timeoutMs %p', (timeoutMs) => {
    expectFailure(
      parseIpcFrame(JSON.stringify({ kind: 'request', protocolVersion: 1, id: 1, method: 'host.info', timeoutMs })),
      'INVALID_TIMEOUT',
    );
  });

  it('rejects responses without a result field', () => {
    expectFailure(parseIpcFrame('{"kind":"response","protocolVersion":1,"id":1}'), 'INVALID_FIELD');
  });

  it('rejects frames that try to carry credential material', () => {
    expectFailure(
      parseIpcFrame(JSON.stringify({ kind: 'request', protocolVersion: 1, id: 1, method: 'host.info', token: 'x' })),
      'INVALID_FIELD',
    );
    expectFailure(
      parseIpcFrame(
        JSON.stringify({ kind: 'response', protocolVersion: 1, id: 1, result: {}, cookie: 'sid=1' }),
      ),
      'INVALID_FIELD',
    );
  });

  it('never throws, whatever the input', () => {
    const inputs = ['', ' ', 'null', '{}', '{', '{"kind":1}', '{"kind":"request"}', '\u0000', 'true', '[]'];
    for (const input of inputs) {
      expect(() => parseIpcFrame(input)).not.toThrow();
    }
  });
});

describe('encodeIpcFrame', () => {
  const frame: CapabilityIpcFrame = { kind: 'request', protocolVersion: 1, id: 1, method: 'host.info' };

  it('serializes one frame per line and round-trips through the parser', () => {
    const encoded = encodeIpcFrame(frame);
    expect(encoded.endsWith('\n')).toBe(true);
    expect(encoded.trimEnd().includes('\n')).toBe(false);
    expect(expectSuccess(parseIpcFrame(encoded))).toEqual(frame);
  });

  it('refuses to silently exceed the frame budget', () => {
    expect(() => encodeIpcFrame(frame, 8)).toThrow(RangeError);
  });
});

describe('JsonlFrameReader', () => {
  it('reassembles frames split across chunks', () => {
    const reader = new JsonlFrameReader();
    const first = encodeIpcFrame({ kind: 'request', protocolVersion: 1, id: 1, method: 'host.info' });
    const second = encodeIpcFrame({ kind: 'cancel', protocolVersion: 1, id: 1 });
    const joined = first + second;

    const results: IpcParseResult[] = [];
    for (const char of joined.slice(0, 10)) results.push(...reader.push(char));
    results.push(...reader.push(joined.slice(10)));

    expect(results).toHaveLength(2);
    expect(results.map((result) => result.ok)).toEqual([true, true]);
  });

  it('accepts CRLF line endings and skips blank lines', () => {
    const reader = new JsonlFrameReader();
    const line = '{"kind":"cancel","protocolVersion":1,"id":2}';
    const results = reader.push(`\r\n${line}\r\n\r\n`);
    expect(results).toHaveLength(1);
    expectSuccess(results[0] as IpcParseResult);
  });

  it('reports an oversized line once and resynchronizes on the next newline', () => {
    const reader = new JsonlFrameReader({ maxFrameBytes: 128 });
    expectFailure(reader.push('x'.repeat(200))[0] as IpcParseResult, 'FRAME_TOO_LARGE');

    const next = encodeIpcFrame({ kind: 'request', protocolVersion: 1, id: 3, method: 'host.info' });
    const results = reader.push(`\n${next}`);
    expect(results).toHaveLength(1);
    expectSuccess(results[0] as IpcParseResult);
  });

  it('drops a half-read line on reset', () => {
    const reader = new JsonlFrameReader();
    reader.push('{"kind":"req');
    expect(reader.pendingBytes).toBeGreaterThan(0);
    reader.reset();
    expect(reader.pendingBytes).toBe(0);
  });
});

describe('id validation', () => {
  it('accepts positive safe integers and UUID v4 values', () => {
    expect(isValidRequestId(1)).toBe(true);
    expect(isValidRequestId(Number.MAX_SAFE_INTEGER)).toBe(true);
    expect(isValidRequestId(UUID_V4)).toBe(true);
    expect(isUuidV4(UUID_V4)).toBe(true);
  });

  it('rejects everything else', () => {
    for (const value of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 2, '', 'abc', null, undefined, {}, []]) {
      expect(isValidRequestId(value)).toBe(false);
    }
    expect(isUuidV4('3f2b9c1e-8f4a-1c2d-9e7b-1a2b3c4d5e6f')).toBe(false);
  });
});

describe('RequestIdGuard', () => {
  it('rejects duplicate UUID ids until they are released', () => {
    const guard = new RequestIdGuard('uuid');
    expect(guard.register(UUID_V4).ok).toBe(true);
    const duplicate = guard.register(UUID_V4);
    expect(duplicate).toMatchObject({ ok: false, code: 'DUPLICATE_ID' });
    expect(guard.release(UUID_V4)).toBe(true);
    expect(guard.register(UUID_V4).ok).toBe(true);
    expect(guard.inFlight).toBe(1);
  });

  it('enforces strictly increasing integer ids in sequence mode', () => {
    const guard = new RequestIdGuard('sequence');
    expect(guard.register(1).ok).toBe(true);
    expect(guard.register(2).ok).toBe(true);
    expect(guard.register(2)).toMatchObject({ ok: false, code: 'OUT_OF_ORDER_ID' });
    expect(guard.register(1)).toMatchObject({ ok: false, code: 'OUT_OF_ORDER_ID' });
    expect(guard.register(UUID_V4)).toMatchObject({ ok: false, code: 'INVALID_ID' });
  });
});
