/**
 * Deterministic per-host loopback IP allocator (`127.0.1.x` / `127.0.1.1`..`127.0.254.254`).
 *
 * Every tunnel-backed remote host receives its own dedicated loopback IP so
 * Android WebView isolates Cookies, `localStorage`, `IndexedDB`, and Service
 * Workers by origin (mitigating cross-port Cookie bleed / dsh-go A-13).
 *
 * `127.0.0.1` (and all of `127.0.0.0/24`) is strictly reserved for the on-device
 * local DSH engine and is NEVER allocated or accepted here.
 *
 * Default mode allocates strictly within `127.0.1.1..127.0.1.254` (matching
 * `hosts.schema.json`'s `127.0.1.0/24` contract for up to 254 tunnel hosts, well
 * above `maxItems: 64`). Extended mode (`extendedRange: true`) allows the wider
 * `127.0.1.1..127.0.254.254` pool (64,516 usable addresses) while always
 * skipping `.0` and `.255` host octets and `127.0.0.*`.
 *
 * @module @dsh-instant/dsh-remote-transport
 */

import { createHash } from 'node:crypto';

import { isLoopbackTunnelIp } from '@dsh-instant/android-protocol';

import { RemoteTransportError } from './errors.js';

const SLASH24_CAPACITY = 254; // 127.0.1.1 .. 127.0.1.254
const EXTENDED_THIRD_OCTETS = 254; // 1 .. 254
const EXTENDED_CAPACITY = EXTENDED_THIRD_OCTETS * SLASH24_CAPACITY; // 64,516

const EXTENDED_LOOPBACK_REGEX =
  /^127\.0\.([1-9]|[1-9][0-9]|1[0-9]{2}|2[0-4][0-9]|25[0-4])\.([1-9]|[1-9][0-9]|1[0-9]{2}|2[0-4][0-9]|25[0-4])$/;

export interface LoopbackAllocatorOptions {
  /**
   * When true, permits `127.0.1.1`..`127.0.254.254`. Defaults to false
   * (`127.0.1.1`..`127.0.1.254`), which matches `hosts.schema.json`.
   */
  readonly extendedRange?: boolean;
}

/**
 * Returns true if `ip` is a valid dedicated tunnel loopback address.
 * Never returns true for `127.0.0.1`, `127.0.0.*`, `*.0`, `*.255`, or non-127 IPs.
 */
export function isValidTunnelLoopbackIp(ip: string, options: LoopbackAllocatorOptions = {}): boolean {
  if (typeof ip !== 'string') return false;
  if (ip === '127.0.0.1' || ip.startsWith('127.0.0.')) return false;
  return options.extendedRange === true ? EXTENDED_LOOPBACK_REGEX.test(ip) : isLoopbackTunnelIp(ip);
}

/**
 * Maps a zero-based slot index into a dedicated loopback IPv4 string.
 * - Index `0..253` → `127.0.1.1`..`127.0.1.254`
 * - Index `254..64515` → `127.0.2.1`..`127.0.254.254`
 */
function slotToIp(slot: number, extendedRange: boolean): string {
  const capacity = extendedRange ? EXTENDED_CAPACITY : SLASH24_CAPACITY;
  const normalized = ((slot % capacity) + capacity) % capacity;
  const third = Math.floor(normalized / SLASH24_CAPACITY) + 1;
  const fourth = (normalized % SLASH24_CAPACITY) + 1;
  return `127.0.${String(third)}.${String(fourth)}`;
}

/** Deterministic initial slot derived from `hostId` via SHA-256. */
export function hashHostIdToSlot(hostId: string, extendedRange = false): number {
  const digest = createHash('sha256').update(`dsh-remote-loopback:v1:${hostId}`).digest();
  const value = digest.readUInt32BE(0);
  const capacity = extendedRange ? EXTENDED_CAPACITY : SLASH24_CAPACITY;
  return value % capacity;
}

/**
 * Deterministic, collision-free per-host loopback IP allocator.
 */
export class LoopbackAllocator {
  readonly #extendedRange: boolean;
  readonly #hostToIp = new Map<string, string>();
  readonly #ipToHost = new Map<string, string>();

  constructor(options: LoopbackAllocatorOptions = {}) {
    this.#extendedRange = options.extendedRange === true;
  }

  /** Total address capacity of this allocator. */
  get capacity(): number {
    return this.#extendedRange ? EXTENDED_CAPACITY : SLASH24_CAPACITY;
  }

  /** Number of currently allocated hosts. */
  get size(): number {
    return this.#hostToIp.size;
  }

  /** Look up the loopback IP currently assigned to `hostId`, if any. */
  get(hostId: string): string | undefined {
    return this.#hostToIp.get(hostId);
  }

  /** Look up the `hostId` that currently owns `ip`, if any. */
  ownerOf(ip: string): string | undefined {
    return this.#ipToHost.get(ip);
  }

  /**
   * Reserve a specific persisted `ip` for `hostId` (e.g., when loading `hosts.json`).
   * Rejects `127.0.0.1`, addresses outside the allowed range, or collisions with another host.
   */
  reserve(hostId: string, ip: string): string {
    assertNonEmptyHostId(hostId);
    if (!isValidTunnelLoopbackIp(ip, { extendedRange: this.#extendedRange })) {
      throw new RemoteTransportError(
        'LOOPBACK_FORBIDDEN',
        `loopback address "${ip}" is forbidden; must be inside ${this.#extendedRange ? '127.0.1.1..127.0.254.254' : '127.0.1.1..127.0.1.254'} and never 127.0.0.1`,
      );
    }

    const currentForHost = this.#hostToIp.get(hostId);
    if (currentForHost === ip) return ip;

    const owner = this.#ipToHost.get(ip);
    if (owner !== undefined && owner !== hostId) {
      throw new RemoteTransportError(
        'LOOPBACK_COLLISION',
        `loopback address "${ip}" is already assigned to host "${owner}"`,
      );
    }

    if (currentForHost !== undefined) {
      this.#ipToHost.delete(currentForHost);
    }
    this.#hostToIp.set(hostId, ip);
    this.#ipToHost.set(ip, hostId);
    return ip;
  }

  /**
   * Allocate (or return the existing) deterministic loopback IP for `hostId`.
   *
   * - If `hostId` already has an assignment, returns it unchanged.
   * - If `preferredIp` is supplied and valid and free, reserves and returns it.
   * - Otherwise hashes `hostId` deterministically into a slot and linearly probes
   *   on collision until a free address is found.
   */
  allocate(hostId: string, preferredIp?: string): string {
    assertNonEmptyHostId(hostId);

    const existing = this.#hostToIp.get(hostId);
    if (existing !== undefined) {
      if (preferredIp !== undefined && preferredIp !== existing) {
        return this.reserve(hostId, preferredIp);
      }
      return existing;
    }

    if (preferredIp !== undefined) {
      return this.reserve(hostId, preferredIp);
    }

    const capacity = this.capacity;
    if (this.#ipToHost.size >= capacity) {
      throw new RemoteTransportError(
        'LOOPBACK_POOL_EXHAUSTED',
        `all ${String(capacity)} dedicated loopback addresses are in use`,
      );
    }

    const startSlot = hashHostIdToSlot(hostId, this.#extendedRange);
    for (let offset = 0; offset < capacity; offset += 1) {
      const candidate = slotToIp(startSlot + offset, this.#extendedRange);
      if (!this.#ipToHost.has(candidate)) {
        this.#hostToIp.set(hostId, candidate);
        this.#ipToHost.set(candidate, hostId);
        return candidate;
      }
    }

    /* c8 ignore next */
    throw new RemoteTransportError('LOOPBACK_POOL_EXHAUSTED', 'no free loopback address available');
  }

  /** Release the loopback IP owned by `hostId` so it can be reused after deletion. */
  release(hostId: string): boolean {
    const ip = this.#hostToIp.get(hostId);
    if (ip === undefined) return false;
    this.#hostToIp.delete(hostId);
    this.#ipToHost.delete(ip);
    return true;
  }

  /** Snapshot of all current `hostId -> ip` assignments. */
  snapshot(): ReadonlyMap<string, string> {
    return new Map(this.#hostToIp);
  }
}

function assertNonEmptyHostId(hostId: string): void {
  if (typeof hostId !== 'string' || hostId.trim().length === 0) {
    throw new RemoteTransportError('INVALID_ENDPOINT', 'hostId must be a non-empty string');
  }
}
