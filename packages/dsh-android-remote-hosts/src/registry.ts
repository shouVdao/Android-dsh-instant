/**
 * Canonical, secret-free persisted host registry store.
 *
 * Every read and write validates against `@dsh-instant/android-protocol`'s
 * `hosts.schema.json` contract (`parseHostRegistry` + `findRegistryIssues`),
 * ensuring tokens, cookies, QR fragments, passwords, and SSH private keys can
 * never be written to `hosts.json`.
 *
 * @module @dsh-instant/dsh-android-remote-hosts
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import {
  HOST_REGISTRY_SCHEMA_VERSION,
  findRegistryIssues,
  parseHostRegistry,
  type HostEntry,
  type HostRegistry,
} from '@dsh-instant/android-protocol';

export interface HostRegistryStoreOptions {
  /** Absolute path to `hosts.json`. Defaults to `<DSH_HOME>/../hosts/hosts.json` or `<DSH_HOME>/hosts.json`. */
  readonly filePath?: string;
}

export function resolveDefaultHostsFilePath(): string {
  const dshHome = process.env['DSH_HOME'];
  if (typeof dshHome === 'string' && dshHome.length > 0) {
    // On Android, DSH_HOME is `<filesDir>/dsh-home`, and Kotlin's `FilesHostStore`
    // writes `<filesDir>/hosts/hosts.json`. Mirroring the exact same location
    // keeps the metadata mirror unified across processes.
    if (dshHome.endsWith('/dsh-home') || dshHome.endsWith('\\dsh-home')) {
      return join(dirname(dshHome), 'hosts', 'hosts.json');
    }
    return join(dshHome, 'hosts', 'hosts.json');
  }
  return join(process.cwd(), '.dsh-hosts', 'hosts.json');
}

export class HostRegistryStore {
  readonly filePath: string;
  #registry: HostRegistry = { schemaVersion: HOST_REGISTRY_SCHEMA_VERSION, hosts: [] };

  constructor(options: HostRegistryStoreOptions = {}) {
    this.filePath = options.filePath ?? resolveDefaultHostsFilePath();
  }

  /** Load from disk if present; invalid documents keep an empty in-memory registry. */
  load(): HostRegistry {
    if (!existsSync(this.filePath)) {
      this.#registry = { schemaVersion: HOST_REGISTRY_SCHEMA_VERSION, hosts: [] };
      return this.#registry;
    }
    const raw = readFileSync(this.filePath, 'utf8');
    const parsed = parseHostRegistry(raw);
    if (!parsed.ok) {
      this.#registry = { schemaVersion: HOST_REGISTRY_SCHEMA_VERSION, hosts: [] };
      return this.#registry;
    }
    this.#registry = parsed.registry;
    return this.#registry;
  }

  /** Parse and adopt a registry JSON snapshot synced from the Kotlin shell. */
  adoptJson(rawJson: string): HostRegistry {
    const parsed = parseHostRegistry(rawJson);
    if (!parsed.ok) {
      throw new Error(`invalid host registry snapshot: ${parsed.error.message}`);
    }
    this.#registry = parsed.registry;
    this.#writeToDisk(this.#registry);
    return this.#registry;
  }

  get snapshot(): HostRegistry {
    return this.#registry;
  }

  list(): readonly HostEntry[] {
    return this.#registry.hosts;
  }

  getById(id: string): HostEntry | undefined {
    return this.#registry.hosts.find((host) => host.id === id);
  }

  /** Add or replace a host entry, validating the full registry before writing. */
  upsert(entry: HostEntry): HostRegistry {
    const existingIndex = this.#registry.hosts.findIndex((host) => host.id === entry.id);
    const nextHosts = existingIndex === -1
      ? [...this.#registry.hosts, entry]
      : this.#registry.hosts.map((host, idx) => (idx === existingIndex ? entry : host));
    return this.replaceAll(nextHosts);
  }

  remove(id: string): { readonly removed: boolean; readonly registry: HostRegistry } {
    const nextHosts = this.#registry.hosts.filter((host) => host.id !== id);
    if (nextHosts.length === this.#registry.hosts.length) {
      return { removed: false, registry: this.#registry };
    }
    return { removed: true, registry: this.replaceAll(nextHosts) };
  }

  touchLastUsed(id: string, isoTimestamp: string = new Date().toISOString()): HostRegistry {
    const exists = this.#registry.hosts.some((host) => host.id === id);
    if (!exists) return this.#registry;
    const nextHosts = this.#registry.hosts.map((host) =>
      host.id === id ? { ...host, lastUsedAt: isoTimestamp } : host,
    );
    return this.replaceAll(nextHosts);
  }

  replaceAll(hosts: readonly HostEntry[]): HostRegistry {
    const candidate: HostRegistry = {
      schemaVersion: HOST_REGISTRY_SCHEMA_VERSION,
      hosts: [...hosts],
      updatedAt: new Date().toISOString(),
    };
    const issues = findRegistryIssues(candidate);
    if (issues.length > 0) {
      throw new Error(`refusing to persist invalid host registry: ${issues.map((issue) => issue.message).join('; ')}`);
    }
    this.#writeToDisk(candidate);
    this.#registry = candidate;
    return candidate;
  }

  renderJson(): string {
    return `${JSON.stringify(this.#registry, null, 2)}\n`;
  }

  #writeToDisk(registry: HostRegistry): void {
    const dir = dirname(this.filePath);
    mkdirSync(dir, { recursive: true });
    const text = `${JSON.stringify(registry, null, 2)}\n`;
    const temp = `${this.filePath}.next`;
    writeFileSync(temp, text, { encoding: 'utf8', mode: 0o600 });
    try {
      renameSync(temp, this.filePath);
    } catch {
      writeFileSync(this.filePath, text, { encoding: 'utf8', mode: 0o600 });
    }
  }
}
