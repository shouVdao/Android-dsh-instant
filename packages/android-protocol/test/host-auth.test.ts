import { describe, expect, it } from 'vitest';

import {
  AUTH_CREDENTIAL_MIN_LENGTH,
  HOST_AUTH_DIRECTIONS,
  HOST_AUTH_FRAME_TYPES,
  isHostAuthFrameType,
  parseHostAuthFrame,
  type HostAuthFrame,
  type HostAuthParseResult,
} from '../src/index.js';

const CREDENTIAL = 'A'.repeat(AUTH_CREDENTIAL_MIN_LENGTH);
const NOW = '2026-12-04T12:00:00.000Z';

function expectFailure(result: HostAuthParseResult, code: string): void {
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.error.code).toBe(code);
}

function expectSuccess(result: HostAuthParseResult): HostAuthFrame {
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(`expected success, got ${result.error.code}: ${result.error.message}`);
  return result.frame;
}

describe('parseHostAuthFrame: lifecycle frames', () => {
  it('accepts starting', () => {
    const frame = expectSuccess(
      parseHostAuthFrame(
        JSON.stringify({
          type: 'starting',
          protocolVersion: 1,
          hostId: 'phone-local',
          pid: 4242,
          startedAt: NOW,
          runtimeVersion: '24.22.3',
        }),
      ),
    );
    expect(frame).toMatchObject({ type: 'starting', pid: 4242 });
  });

  it('accepts a 32-byte base64url credential', () => {
    const frame = expectSuccess(
      parseHostAuthFrame(
        JSON.stringify({ type: 'auth-credential', protocolVersion: 1, credential: CREDENTIAL, expiresAt: NOW }),
      ),
    );
    expect(frame).toMatchObject({ type: 'auth-credential', credential: CREDENTIAL });
  });

  it('accepts ready', () => {
    const frame = expectSuccess(
      parseHostAuthFrame(
        JSON.stringify({
          type: 'ready',
          protocolVersion: 1,
          host: '127.0.0.1',
          port: 8787,
          profile: 'personal',
          capabilities: ['notification.show'],
        }),
      ),
    );
    expect(frame).toMatchObject({ type: 'ready', port: 8787, profile: 'personal' });
  });

  it('accepts fatal', () => {
    const frame = expectSuccess(
      parseHostAuthFrame(
        JSON.stringify({
          type: 'fatal',
          protocolVersion: 1,
          code: 'RUNTIME_MISSING',
          message: 'bundled Node runtime is missing',
          exitCode: 2,
        }),
      ),
    );
    expect(frame).toMatchObject({ type: 'fatal', code: 'RUNTIME_MISSING' });
  });

  it('accepts shutdown and shutdown-complete', () => {
    expect(
      expectSuccess(parseHostAuthFrame(JSON.stringify({ type: 'shutdown', protocolVersion: 1, graceMs: 5000 }))),
    ).toMatchObject({ type: 'shutdown', graceMs: 5000 });
    expect(
      expectSuccess(
        parseHostAuthFrame(JSON.stringify({ type: 'shutdown-complete', protocolVersion: 1, exitCode: 0, clean: true })),
      ),
    ).toMatchObject({ type: 'shutdown-complete', exitCode: 0 });
  });
});

describe('parseHostAuthFrame: rejections', () => {
  it('rejects malformed JSON', () => {
    expectFailure(parseHostAuthFrame('{oops'), 'MALFORMED_FRAME');
  });

  it('rejects oversized frames', () => {
    expectFailure(parseHostAuthFrame('x'.repeat(128), { maxFrameBytes: 64 }), 'FRAME_TOO_LARGE');
  });

  it('rejects unsupported versions', () => {
    expectFailure(
      parseHostAuthFrame(JSON.stringify({ type: 'starting', protocolVersion: 2, pid: 1, startedAt: NOW })),
      'UNSUPPORTED_VERSION',
    );
  });

  it('rejects short credentials', () => {
    expectFailure(
      parseHostAuthFrame(
        JSON.stringify({ type: 'auth-credential', protocolVersion: 1, credential: 'A'.repeat(42), expiresAt: NOW }),
      ),
      'INVALID_FRAME',
    );
  });

  it('rejects credentials with non-base64url characters', () => {
    expectFailure(
      parseHostAuthFrame(
        JSON.stringify({
          type: 'auth-credential',
          protocolVersion: 1,
          credential: `${'A'.repeat(42)}+`,
          expiresAt: NOW,
        }),
      ),
      'INVALID_FRAME',
    );
  });

  it('rejects ready frames that bind a non-loopback host', () => {
    expectFailure(
      parseHostAuthFrame(
        JSON.stringify({ type: 'ready', protocolVersion: 1, host: '0.0.0.0', port: 8787, profile: 'personal' }),
      ),
      'INVALID_FRAME',
    );
  });

  it('rejects privileged or out-of-range ports', () => {
    for (const port of [80, 0, 70000]) {
      expectFailure(
        parseHostAuthFrame(
          JSON.stringify({ type: 'ready', protocolVersion: 1, host: '127.0.0.1', port, profile: 'personal' }),
        ),
        'INVALID_FRAME',
      );
    }
  });

  it('rejects unknown fatal codes', () => {
    expectFailure(
      parseHostAuthFrame(
        JSON.stringify({ type: 'fatal', protocolVersion: 1, code: 'PANIC', message: 'nope' }),
      ),
      'INVALID_FRAME',
    );
  });

  it('rejects frames with unknown extra properties', () => {
    expectFailure(
      parseHostAuthFrame(JSON.stringify({ type: 'shutdown', protocolVersion: 1, token: 'leak' })),
      'INVALID_FRAME',
    );
  });
});

describe('host auth frame directions', () => {
  it('declares exactly one direction per frame type', () => {
    expect(Object.keys(HOST_AUTH_DIRECTIONS).sort()).toEqual([...HOST_AUTH_FRAME_TYPES].sort());
  });

  it('keeps auth-credential and shutdown as shell -> host', () => {
    const fromShell = HOST_AUTH_FRAME_TYPES.filter(
      (type) => HOST_AUTH_DIRECTIONS[type] === 'shell->host',
    );
    expect(fromShell).toEqual(['auth-credential', 'shutdown']);
  });

  it('recognizes frame type names', () => {
    expect(isHostAuthFrameType('ready')).toBe(true);
    expect(isHostAuthFrameType('READY')).toBe(false);
    expect(isHostAuthFrameType(42)).toBe(false);
  });
});
