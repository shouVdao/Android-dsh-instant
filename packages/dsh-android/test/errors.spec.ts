import { describe, expect, it } from 'vitest';

import {
  ANDROID_CAPABILITY_ERROR_CODES,
  AndroidCapabilityError,
  isAndroidCapabilityError,
  isAndroidCapabilityErrorCode,
  toAndroidCapabilityError,
} from '../src/index.js';

describe('AndroidCapabilityError', () => {
  it('serializes and restores every public code', () => {
    for (const code of ANDROID_CAPABILITY_ERROR_CODES) {
      const error = new AndroidCapabilityError(code, `failure ${code}`, {
        retryable: code === 'TIMEOUT' || code === 'UNAVAILABLE',
      });
      const wire = error.toWire();
      expect(wire).toEqual({
        code,
        message: `failure ${code}`,
        retryable: code === 'TIMEOUT' || code === 'UNAVAILABLE',
      });

      const restored = AndroidCapabilityError.fromWire(JSON.parse(JSON.stringify(wire)));
      expect(restored).toBeInstanceOf(AndroidCapabilityError);
      expect(restored.code).toBe(code);
      expect(restored.message).toBe(`failure ${code}`);
      expect(restored.retryable).toBe(code === 'TIMEOUT' || code === 'UNAVAILABLE');
    }
  });

  it('omits undefined diagnostic members and keeps explicit data', () => {
    expect(new AndroidCapabilityError('UNAVAILABLE', 'no transport').toWire()).toEqual({
      code: 'UNAVAILABLE',
      message: 'no transport',
      retryable: false,
    });

    const withData = new AndroidCapabilityError('TIMEOUT', 'pick timed out', {
      retryable: true,
      data: { stage: 'picker' },
    });
    expect(withData.toWire()).toMatchObject({ data: { stage: 'picker' }, retryable: true });
  });

  it('degrades unknown wire codes to UNAVAILABLE without throwing', () => {
    expect(AndroidCapabilityError.fromWire({ code: 'SOMETHING_NATIVE', message: 'boom' })).toMatchObject({
      code: 'UNAVAILABLE',
      message: 'boom',
      retryable: false,
    });
    expect(AndroidCapabilityError.fromWire(null)).toMatchObject({
      code: 'UNAVAILABLE',
      message: 'Android capability request failed',
    });
    expect(AndroidCapabilityError.fromWire({ code: 'INTERNAL', message: '' }).message).toBe(
      'Android capability request failed',
    );
  });

  it('exposes structural detection and safe wrapping', () => {
    const source = new Error('native transport died');
    const wrapped = toAndroidCapabilityError(source);
    expect(wrapped.code).toBe('UNAVAILABLE');
    expect(wrapped.cause).toBe(source);
    expect(wrapped.message).toBe('native transport died');

    const structural = { name: 'AndroidCapabilityError', code: 'PERMISSION_DENIED', message: 'camera denied' };
    expect(isAndroidCapabilityError(structural)).toBe(true);
    expect(isAndroidCapabilityError({ name: 'Error', code: 'PERMISSION_DENIED', message: 'x' })).toBe(false);
    expect(isAndroidCapabilityError('PERMISSION_DENIED')).toBe(false);

    expect(isAndroidCapabilityErrorCode('PAYLOAD_TOO_LARGE')).toBe(true);
    expect(isAndroidCapabilityErrorCode('CANCELLED')).toBe(false);
  });

  it('keeps the public code list stable', () => {
    expect(ANDROID_CAPABILITY_ERROR_CODES).toEqual([
      'PERMISSION_DENIED',
      'USER_CANCELLED',
      'UNAVAILABLE',
      'TIMEOUT',
      'INVALID_URI',
      'PAYLOAD_TOO_LARGE',
    ]);
  });
});
