/**
 * On-demand downloader, mandatory SHA-256 verifier, atomic extractor, and cleaner
 * for the optional Linux userland rootfs (`filesDir/linux-userland/`).
 * @module @dsh-instant/dsh-android-linux-userland/rootfs
 */

import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream, existsSync, readFileSync } from 'node:fs';
import { lstat, mkdir, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { LinuxUserlandError } from './errors.js';
import { ensureDevView, resolveLauncherPath } from './guest.js';
import { detectCompression, extractTarArchive } from './tar.js';

export type RootfsPhase =
  | 'not_installed'
  | 'downloading'
  | 'verifying'
  | 'extracting'
  | 'ready'
  | 'error';

export interface InstalledRootfsManifest {
  readonly schema: 1;
  readonly abi: string;
  readonly distro: string;
  readonly version: string;
  readonly sha256: string;
  readonly archiveBytes: number;
  readonly diskBytes: number;
  readonly sourceUrl: string;
  readonly installedAt: string;
}

export interface RootfsProgress {
  readonly bytesDownloaded: number;
  readonly totalBytes: number | null;
  readonly percent: number | null;
}

export interface RootfsStatus {
  readonly phase: RootfsPhase;
  readonly installed: boolean;
  readonly enabled: boolean;
  readonly active: boolean;
  readonly abi: string;
  readonly rootDir: string;
  readonly currentDir: string;
  readonly devViewDir: string;
  readonly launcherPath: string | null;
  readonly launcherAvailable: boolean;
  readonly diskBytes: number;
  readonly manifest: InstalledRootfsManifest | null;
  readonly progress: RootfsProgress | null;
  readonly error: string | null;
  readonly defaultAsset: {
    readonly url: string;
    readonly sha256: string;
    readonly version: string;
    readonly distro: string;
  };
}

export interface InstallRootfsRequest {
  readonly url: string;
  readonly sha256: string;
  readonly version?: string;
  readonly distro?: string;
  readonly abi?: string;
  readonly allowLoopbackHttp?: boolean;
}

export interface RootfsManagerOptions {
  /** Base `<appData>/linux-userland` directory. */
  readonly rootDir: string;
  /** Read-only Android `nativeLibraryDir` containing `libdsh_tawcroot.so`. */
  readonly nativeLibDir?: string;
  /** Target Android ABI label. Default `arm64-v8a`. */
  readonly abi?: string;
  /** Default GitHub Release asset metadata shown in the client UI. */
  readonly defaultAssetUrl?: string;
  readonly defaultAssetSha256?: string;
  readonly defaultAssetVersion?: string;
  readonly defaultAssetDistro?: string;
  /** Injectable fetch implementation for unit testing. */
  readonly fetchImpl?: typeof fetch;
}

const SHA256_RE = /^[0-9a-f]{64}$/i;
const DEFAULT_RELEASE_ASSET_URL =
  'https://github.com/shouVdao/Android-dsh-instant/releases/latest/download/linux-userland-rootfs-arm64.tar.zst';

interface PersistedState {
  readonly enabled: boolean;
  readonly manifest: InstalledRootfsManifest | null;
}

export function validateAssetUrl(rawUrl: string, allowLoopbackHttp = false): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new LinuxUserlandError('INVALID_URL', `Invalid rootfs download URL: ${rawUrl}`);
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new LinuxUserlandError('INVALID_URL', 'Rootfs URL must not contain embedded credentials');
  }
  if (parsed.protocol === 'https:') {
    return parsed;
  }
  if (
    allowLoopbackHttp &&
    parsed.protocol === 'http:' &&
    (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')
  ) {
    return parsed;
  }
  throw new LinuxUserlandError(
    'INVALID_URL',
    `Rootfs URL must use https:// (got ${parsed.protocol})`,
  );
}

export function validateSha256(raw: string): string {
  const normalized = raw.trim().toLowerCase();
  if (!SHA256_RE.test(normalized)) {
    throw new LinuxUserlandError(
      'INVALID_SHA256',
      'A 64-character hexadecimal SHA-256 checksum is required to install rootfs',
    );
  }
  return normalized;
}

async function computeDirBytes(dir: string): Promise<number> {
  let total = 0;
  async function walk(current: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        const s = await stat(full).catch(() => undefined);
        if (s !== undefined) total += s.size;
      }
    }
  }
  await walk(dir);
  return total;
}

export class RootfsManager {
  readonly rootDir: string;
  readonly currentDir: string;
  readonly previousDir: string;
  readonly tmpDir: string;
  readonly devViewDir: string;
  readonly stateFile: string;
  private readonly nativeLibDir: string | undefined;
  private readonly abi: string;
  private readonly fetchImpl: typeof fetch;
  private readonly defaultAsset: {
    readonly url: string;
    readonly sha256: string;
    readonly version: string;
    readonly distro: string;
  };

  private phase: RootfsPhase = 'not_installed';
  private enabled = true;
  private manifest: InstalledRootfsManifest | null = null;
  private progress: RootfsProgress | null = null;
  private lastError: string | null = null;
  private busy = false;

  constructor(options: RootfsManagerOptions) {
    this.rootDir = path.resolve(options.rootDir);
    this.currentDir = path.join(this.rootDir, 'current');
    this.previousDir = path.join(this.rootDir, 'previous');
    this.tmpDir = path.join(this.rootDir, '.tmp');
    this.devViewDir = path.join(this.rootDir, 'dev-view');
    this.stateFile = path.join(this.rootDir, 'state.json');
    this.nativeLibDir = options.nativeLibDir;
    this.abi = options.abi ?? 'arm64-v8a';
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.defaultAsset = {
      url: options.defaultAssetUrl ?? DEFAULT_RELEASE_ASSET_URL,
      sha256: options.defaultAssetSha256 ?? '',
      version: options.defaultAssetVersion ?? 'alpine-3.21.3',
      distro: options.defaultAssetDistro ?? 'alpine',
    };
    this.loadStateFromDisk();
  }

  private loadStateFromDisk(): void {
    try {
      if (!existsSync(this.stateFile)) {
        this.phase = this.verifyCurrentTreePresent() ? 'ready' : 'not_installed';
        return;
      }
      const parsed = JSON.parse(readFileSync(this.stateFile, 'utf8')) as Partial<PersistedState>;
      this.enabled = parsed.enabled !== false;
      this.manifest = parsed.manifest ?? null;
      if (this.manifest !== null && this.verifyCurrentTreePresent()) {
        this.phase = 'ready';
      } else {
        this.manifest = null;
        this.phase = 'not_installed';
      }
    } catch {
      this.manifest = null;
      this.phase = 'not_installed';
    }
  }

  private async saveStateToDisk(): Promise<void> {
    await mkdir(this.rootDir, { recursive: true });
    const payload: PersistedState = {
      enabled: this.enabled,
      manifest: this.manifest,
    };
    const tmp = `${this.stateFile}.tmp`;
    await writeFile(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    await rename(tmp, this.stateFile);
  }

  private verifyCurrentTreePresent(): boolean {
    return (
      existsSync(this.currentDir) &&
      (existsSync(path.join(this.currentDir, 'bin', 'bash')) ||
        existsSync(path.join(this.currentDir, 'bin', 'sh'))) &&
      existsSync(path.join(this.currentDir, 'usr', 'bin', 'env'))
    );
  }

  launcherPath(): string | undefined {
    return resolveLauncherPath(this.nativeLibDir);
  }

  isInstalled(): boolean {
    return this.phase === 'ready' && this.verifyCurrentTreePresent();
  }

  isGuestActive(): boolean {
    return this.enabled && this.isInstalled() && this.launcherPath() !== undefined;
  }

  getStatus(): RootfsStatus {
    const launcher = this.launcherPath() ?? null;
    const installed = this.isInstalled();
    return {
      phase: this.phase,
      installed,
      enabled: this.enabled,
      active: this.enabled && installed && launcher !== null,
      abi: this.abi,
      rootDir: this.rootDir,
      currentDir: this.currentDir,
      devViewDir: this.devViewDir,
      launcherPath: launcher,
      launcherAvailable: launcher !== null,
      diskBytes: this.manifest?.diskBytes ?? 0,
      manifest: this.manifest,
      progress: this.progress,
      error: this.lastError,
      defaultAsset: this.defaultAsset,
    };
  }

  async setEnabled(enabled: boolean): Promise<RootfsStatus> {
    this.enabled = enabled;
    await this.saveStateToDisk();
    return this.getStatus();
  }

  /**
   * Download rootfs archive, enforce mandatory SHA-256 verification (deleting the
   * downloaded file immediately on mismatch), extract into staging, verify guest
   * binaries, and atomically swap into `current/`.
   */
  async install(request: InstallRootfsRequest): Promise<RootfsStatus> {
    if (this.busy) {
      throw new LinuxUserlandError('OPERATION_IN_PROGRESS', 'A rootfs operation is already running');
    }
    const url = validateAssetUrl(request.url, request.allowLoopbackHttp === true);
    const expectedSha256 = validateSha256(request.sha256);

    this.busy = true;
    this.lastError = null;
    this.phase = 'downloading';
    this.progress = { bytesDownloaded: 0, totalBytes: null, percent: 0 };

    const opId = randomUUID().slice(0, 8);
    const urlPath = url.pathname.toLowerCase();
    const ext = urlPath.endsWith('.tar.zst')
      ? '.tar.zst'
      : urlPath.endsWith('.tar.gz') || urlPath.endsWith('.tgz')
        ? '.tar.gz'
        : '.tar';
    const partPath = path.join(this.tmpDir, `rootfs-${opId}${ext}.part`);
    const stagingDir = path.join(this.rootDir, `staging-${opId}`);

    try {
      await mkdir(this.tmpDir, { recursive: true });

      const response = await this.fetchImpl(url.toString(), {
        method: 'GET',
        redirect: 'follow',
        headers: { 'user-agent': 'android-dsh-instant-linux-userland/1' },
      });
      if (!response.ok || response.body === null) {
        throw new LinuxUserlandError(
          'DOWNLOAD_FAILED',
          `Failed to download rootfs: HTTP ${response.status} ${response.statusText}`,
        );
      }

      const contentLengthHeader = response.headers.get('content-length');
      const totalBytes =
        contentLengthHeader !== null && /^\d+$/.test(contentLengthHeader)
          ? Number.parseInt(contentLengthHeader, 10)
          : null;

      const hash = createHash('sha256');
      const fileOut = createWriteStream(partPath, { mode: 0o600 });
      let bytesDownloaded = 0;

      const reader = response.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
          hash.update(buf);
          bytesDownloaded += buf.length;
          const ok = fileOut.write(buf);
          if (!ok) {
            await new Promise<void>((resolve, reject) => {
              const onDrain = (): void => {
                fileOut.off('error', onError);
                resolve();
              };
              const onError = (err: Error): void => {
                fileOut.off('drain', onDrain);
                reject(err);
              };
              fileOut.once('drain', onDrain);
              fileOut.once('error', onError);
            });
          }
          this.progress = {
            bytesDownloaded,
            totalBytes,
            percent: totalBytes && totalBytes > 0 ? Math.min(100, Math.round((bytesDownloaded * 100) / totalBytes)) : null,
          };
        }
      } finally {
        reader.releaseLock();
      }

      await new Promise<void>((resolve, reject) => {
        fileOut.once('error', reject);
        fileOut.once('finish', () => resolve());
        fileOut.end();
      });

      // Mandatory SHA-256 verification before any extraction.
      this.phase = 'verifying';
      const actualSha256 = hash.digest('hex').toLowerCase();
      if (actualSha256 !== expectedSha256) {
        // Immediately delete corrupted/tampered archive — never leave it on disk or extract it.
        await rm(partPath, { force: true }).catch(() => undefined);
        throw new LinuxUserlandError(
          'SHA256_MISMATCH',
          `Rootfs SHA-256 mismatch: expected ${expectedSha256}, got ${actualSha256}`,
        );
      }

      // Extract into staging directory.
      this.phase = 'extracting';
      await rm(stagingDir, { recursive: true, force: true });
      await mkdir(stagingDir, { recursive: true });
      await extractTarArchive({
        archivePath: partPath,
        destDir: stagingDir,
        compression: detectCompression(ext),
      });

      // Sanity-check extracted guest tree.
      const hasShell =
        existsSync(path.join(stagingDir, 'bin', 'bash')) ||
        existsSync(path.join(stagingDir, 'bin', 'sh'));
      const hasEnv = existsSync(path.join(stagingDir, 'usr', 'bin', 'env'));
      if (!hasShell || !hasEnv) {
        throw new LinuxUserlandError(
          'INVALID_ROOTFS',
          'Extracted rootfs is missing required guest binaries (/bin/bash or /bin/sh, and /usr/bin/env)',
        );
      }

      // Ensure tawcroot mountpoints exist inside the extracted rootfs.
      for (const rel of ['dev', 'proc', 'sys', 'tmp', 'root', 'workspace', 'var/lib/dsh-app/empty', 'var/lib/dsh-app/shm']) {
        await mkdir(path.join(stagingDir, rel), { recursive: true });
      }

      // Atomic directory swap: current -> previous, staging -> current, rm previous.
      await rm(this.previousDir, { recursive: true, force: true });
      if (existsSync(this.currentDir)) {
        await rename(this.currentDir, this.previousDir);
      }
      try {
        await rename(stagingDir, this.currentDir);
      } catch (swapError) {
        if (existsSync(this.previousDir) && !existsSync(this.currentDir)) {
          await rename(this.previousDir, this.currentDir).catch(() => undefined);
        }
        throw swapError;
      }
      await rm(this.previousDir, { recursive: true, force: true });
      await rm(partPath, { force: true });

      // Prepare dev-view on Linux/Android hosts (non-fatal on Windows test hosts).
      if (process.platform !== 'win32') {
        ensureDevView(this.devViewDir);
      }

      const diskBytes = await computeDirBytes(this.currentDir);
      this.manifest = {
        schema: 1,
        abi: request.abi ?? this.abi,
        distro: request.distro ?? this.defaultAsset.distro,
        version: request.version ?? this.defaultAsset.version,
        sha256: actualSha256,
        archiveBytes: bytesDownloaded,
        diskBytes,
        sourceUrl: url.toString(),
        installedAt: new Date().toISOString(),
      };
      this.enabled = true;
      this.phase = 'ready';
      this.progress = { bytesDownloaded, totalBytes: bytesDownloaded, percent: 100 };
      await this.saveStateToDisk();
      return this.getStatus();
    } catch (error) {
      await rm(partPath, { force: true }).catch(() => undefined);
      await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
      this.lastError = error instanceof Error ? error.message : String(error);
      this.phase = this.verifyCurrentTreePresent() && this.manifest !== null ? 'ready' : 'error';
      throw error;
    } finally {
      this.busy = false;
    }
  }

  /**
   * Remove the installed rootfs, staging/tmp artifacts, and dev-view to reclaim storage.
   * Sessions and `dsh-home/` are never touched.
   */
  async clean(): Promise<{ freedBytes: number; status: RootfsStatus }> {
    if (this.busy) {
      throw new LinuxUserlandError('OPERATION_IN_PROGRESS', 'Cannot clean rootfs while an install is running');
    }
    this.busy = true;
    try {
      const beforeBytes = existsSync(this.rootDir) ? await computeDirBytes(this.rootDir) : 0;
      if (existsSync(this.rootDir)) {
        const entries = await readdir(this.rootDir);
        for (const name of entries) {
          const target = path.join(this.rootDir, name);
          const s = await lstat(target).catch(() => undefined);
          if (s !== undefined) {
            await rm(target, { recursive: true, force: true });
          }
        }
      }
      this.manifest = null;
      this.progress = null;
      this.lastError = null;
      this.phase = 'not_installed';
      return { freedBytes: beforeBytes, status: this.getStatus() };
    } finally {
      this.busy = false;
    }
  }
}
