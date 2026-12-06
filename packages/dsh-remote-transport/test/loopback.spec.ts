import { describe, expect, it } from 'vitest';

import {
  LoopbackAllocator,
  RemoteTransportError,
  hashHostIdToSlot,
  isValidTunnelLoopbackIp,
} from '../src/index.js';

describe('LoopbackAllocator', () => {
  it('maps hostId deterministically to 127.0.1.x and stays idempotent', () => {
    const first = new LoopbackAllocator();
    const second = new LoopbackAllocator();

    const ipA1 = first.allocate('workstation-a');
    const ipA2 = first.allocate('workstation-a');
    const ipAFromFresh = second.allocate('workstation-a');

    expect(ipA1).toBe(ipA2);
    expect(ipA1).toBe(ipAFromFresh);
    expect(ipA1).toMatch(/^127\.0\.1\.([1-9]|[1-9][0-9]|1[0-9]{2}|2[0-4][0-9]|25[0-4])$/);
    expect(ipA1).not.toBe('127.0.0.1');
  });

  it('never allocates 127.0.0.1, .0, or .255 across the full /24 pool', () => {
    const allocator = new LoopbackAllocator();
    const allocated = new Set<string>();

    for (let i = 0; i < 254; i += 1) {
      const ip = allocator.allocate(`host-${String(i)}`);
      expect(ip).not.toBe('127.0.0.1');
      expect(ip.startsWith('127.0.0.')).toBe(false);
      expect(ip.endsWith('.0')).toBe(false);
      expect(ip.endsWith('.255')).toBe(false);
      expect(isValidTunnelLoopbackIp(ip)).toBe(true);
      expect(allocated.has(ip)).toBe(false);
      allocated.add(ip);
    }

    expect(allocated.size).toBe(254);
    expect(() => allocator.allocate('host-overflow')).toThrow(RemoteTransportError);
    try {
      allocator.allocate('host-overflow');
    } catch (error) {
      expect((error as RemoteTransportError).code).toBe('LOOPBACK_POOL_EXHAUSTED');
    }
  });

  it('resolves hash collisions by linear probing without disturbing existing owners', () => {
    // Find two distinct hostIds that hash to the exact same slot in /24.
    const seen = new Map<number, string>();
    let firstId = '';
    let collidingId = '';
    for (let i = 0; i < 10_000; i += 1) {
      const candidate = `collision-host-${String(i)}`;
      const slot = hashHostIdToSlot(candidate, false);
      const prior = seen.get(slot);
      if (prior !== undefined) {
        firstId = prior;
        collidingId = candidate;
        break;
      }
      seen.set(slot, candidate);
    }
    expect(firstId).not.toBe('');
    expect(collidingId).not.toBe('');

    const allocator = new LoopbackAllocator();
    const ip1 = allocator.allocate(firstId);
    const ip2 = allocator.allocate(collidingId);

    expect(ip1).not.toBe(ip2);
    expect(allocator.ownerOf(ip1)).toBe(firstId);
    expect(allocator.ownerOf(ip2)).toBe(collidingId);
    expect(isValidTunnelLoopbackIp(ip2)).toBe(true);
  });

  it('supports reserving persisted IPs and rejects 127.0.0.1 or collisions', () => {
    const allocator = new LoopbackAllocator();
    expect(allocator.reserve('host-a', '127.0.1.7')).toBe('127.0.1.7');
    expect(allocator.allocate('host-a')).toBe('127.0.1.7');

    // Reserving the same IP for another host fails cleanly.
    expect(() => allocator.reserve('host-b', '127.0.1.7')).toThrow(RemoteTransportError);
    // Forbidden addresses are always rejected.
    for (const forbidden of ['127.0.0.1', '127.0.0.2', '127.0.1.0', '127.0.1.255', '192.168.1.5', 'localhost']) {
      expect(() => allocator.reserve('host-b', forbidden)).toThrow(RemoteTransportError);
    }

    // Releasing frees the slot for reuse.
    expect(allocator.release('host-a')).toBe(true);
    expect(allocator.get('host-a')).toBeUndefined();
    expect(allocator.reserve('host-b', '127.0.1.7')).toBe('127.0.1.7');
  });

  it('supports extended 127.0.1.1..127.0.254.254 pool when enabled and still forbids 127.0.0.1', () => {
    const allocator = new LoopbackAllocator({ extendedRange: true });
    expect(allocator.capacity).toBe(254 * 254);
    expect(isValidTunnelLoopbackIp('127.0.42.99', { extendedRange: true })).toBe(true);
    expect(isValidTunnelLoopbackIp('127.0.0.1', { extendedRange: true })).toBe(false);
    expect(isValidTunnelLoopbackIp('127.0.255.1', { extendedRange: true })).toBe(false);
    expect(isValidTunnelLoopbackIp('127.0.1.0', { extendedRange: true })).toBe(false);
    expect(isValidTunnelLoopbackIp('127.0.1.255', { extendedRange: true })).toBe(false);

    const ips = new Set<string>();
    for (let i = 0; i < 300; i += 1) {
      const ip = allocator.allocate(`ext-${String(i)}`);
      expect(ip).not.toBe('127.0.0.1');
      ips.add(ip);
    }
    expect(ips.size).toBe(300);
  });
});
