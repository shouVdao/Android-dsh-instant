/**
 * Pure-JS POSIX/USTAR + PAX + GNU tar extractor with zstd/gzip decompression.
 *
 * Uses Node 24's built-in `zlib.createZstdDecompress()` and `zlib.createGunzip()`
 * so no external binaries or native modules are required on Android.
 *
 * Security & Android SELinux invariants:
 * - Every destination path is normalized and checked to remain strictly inside `destDir`.
 *   Any `..` traversal, NUL byte, or escape throws `TAR_PATH_TRAVERSAL`.
 * - Hard links (`type === '1'`) are materialized by copying the target regular file rather
 *   than calling `link(2)`, which AOSP SELinux (`untrusted_app`) forbids with `EACCES`.
 * - Symlinks are created without dereferencing during extraction (tawcroot resolves
 *   guest-internal symlinks relative to `-r <rootfs>`).
 * @module @dsh-instant/dsh-android-linux-userland/tar
 */

import { createReadStream, createWriteStream } from 'node:fs';
import { chmod, copyFile, mkdir, rm, symlink, unlink } from 'node:fs/promises';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';

import { LinuxUserlandError } from './errors.js';

export type ArchiveCompression = 'zstd' | 'gzip' | 'none';

export interface ExtractTarOptions {
  readonly archivePath: string;
  readonly destDir: string;
  readonly compression?: ArchiveCompression;
  readonly maxEntries?: number;
  readonly maxExtractedBytes?: number;
}

export interface ExtractTarResult {
  readonly entriesExtracted: number;
  readonly bytesExtracted: number;
}

const DEFAULT_MAX_ENTRIES = 120_000;
const DEFAULT_MAX_BYTES = 1024 * 1024 * 1024; // 1 GiB safety cap

export function detectCompression(archivePath: string): ArchiveCompression {
  const lower = archivePath.toLowerCase();
  if (lower.endsWith('.zst') || lower.endsWith('.tzst')) return 'zstd';
  if (lower.endsWith('.gz') || lower.endsWith('.tgz')) return 'gzip';
  return 'none';
}

export function normalizeArchiveEntryPath(rawName: string): string {
  if (rawName.includes('\0')) {
    throw new LinuxUserlandError('TAR_PATH_TRAVERSAL', `Archive entry contains NUL byte: ${JSON.stringify(rawName)}`);
  }
  let cleaned = rawName.replace(/\\/g, '/');
  while (cleaned.startsWith('./')) cleaned = cleaned.slice(2);
  cleaned = cleaned.replace(/^\/+/, '');
  if (cleaned === '' || cleaned === '.') return '';
  const segments = cleaned.split('/').filter((s) => s.length > 0 && s !== '.');
  if (segments.some((s) => s === '..')) {
    throw new LinuxUserlandError('TAR_PATH_TRAVERSAL', `Archive entry escapes destination: ${rawName}`);
  }
  return segments.join('/');
}

function readCString(buf: Buffer, start: number, len: number): string {
  const slice = buf.subarray(start, start + len);
  const nul = slice.indexOf(0);
  return (nul === -1 ? slice : slice.subarray(0, nul)).toString('utf8');
}

function readOctal(buf: Buffer, start: number, len: number): number {
  const slice = buf.subarray(start, start + len);
  // GNU base-256 (binary) encoding for large sizes
  if ((slice[0] ?? 0) & 0x80) {
    let val = 0;
    for (let i = 1; i < slice.length; i += 1) {
      val = val * 256 + (slice[i] ?? 0);
    }
    return val;
  }
  const text = readCString(buf, start, len).trim();
  if (text.length === 0) return 0;
  const parsed = Number.parseInt(text, 8);
  return Number.isFinite(parsed) ? parsed : 0;
}

function isZeroBlock(buf: Buffer): boolean {
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] !== 0) return false;
  }
  return true;
}

function parsePaxRecords(data: Buffer): Record<string, string> {
  const out: Record<string, string> = {};
  const text = data.toString('utf8');
  let cursor = 0;
  while (cursor < text.length) {
    const space = text.indexOf(' ', cursor);
    if (space === -1) break;
    const len = Number.parseInt(text.slice(cursor, space), 10);
    if (!Number.isFinite(len) || len <= 0) break;
    const recordEnd = cursor + len;
    const body = text.slice(space + 1, recordEnd).replace(/\n$/, '');
    const eq = body.indexOf('=');
    if (eq !== -1) {
      out[body.slice(0, eq)] = body.slice(eq + 1);
    }
    cursor = recordEnd;
  }
  return out;
}

function resolveInside(destRoot: string, relativePosix: string): string {
  const resolvedRoot = path.resolve(destRoot);
  const target = path.resolve(resolvedRoot, ...relativePosix.split('/'));
  if (target !== resolvedRoot && !target.startsWith(resolvedRoot + path.sep)) {
    throw new LinuxUserlandError('TAR_PATH_TRAVERSAL', `Resolved path escapes staging root: ${relativePosix}`);
  }
  return target;
}

/**
 * Extract a `.tar`, `.tar.gz`, or `.tar.zst` archive safely into `destDir`.
 */
export async function extractTarArchive(options: ExtractTarOptions): Promise<ExtractTarResult> {
  const destRoot = path.resolve(options.destDir);
  await mkdir(destRoot, { recursive: true });

  const compression = options.compression ?? detectCompression(options.archivePath);
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const maxBytes = options.maxExtractedBytes ?? DEFAULT_MAX_BYTES;

  const source = createReadStream(options.archivePath);
  let decompressor: Transform | undefined;
  if (compression === 'zstd') {
    if (typeof zlib.createZstdDecompress !== 'function') {
      throw new LinuxUserlandError(
        'EXTRACT_FAILED',
        'Node runtime does not expose zlib.createZstdDecompress (Node 24+ required)',
      );
    }
    decompressor = zlib.createZstdDecompress();
  } else if (compression === 'gzip') {
    decompressor = zlib.createGunzip();
  }

  let entriesExtracted = 0;
  let bytesExtracted = 0;

  let buffered: Buffer = Buffer.alloc(0);
  let state: 'header' | 'data' | 'pad' | 'meta' | 'done' = 'header';
  let remaining = 0;
  let padBytes = 0;
  let activeFileStream: ReturnType<typeof createWriteStream> | undefined;
  let activeFilePath = '';
  let activeFileMode = 0o644;
  let metaType = '';
  let metaChunks: Buffer[] = [];
  let pendingPax: Record<string, string> = {};
  let globalPax: Record<string, string> = {};
  let pendingLongName: string | undefined;
  let pendingLongLink: string | undefined;
  let deferredHardLinks: { linkPath: string; targetPath: string; mode: number }[] = [];

  async function finishActiveFile(): Promise<void> {
    if (activeFileStream === undefined) return;
    const stream = activeFileStream;
    const targetPath = activeFilePath;
    const mode = activeFileMode;
    activeFileStream = undefined;
    await new Promise<void>((resolve, reject) => {
      stream.once('error', reject);
      stream.once('finish', () => resolve());
      stream.end();
    });
    if (process.platform !== 'win32') {
      await chmod(targetPath, mode & 0o777).catch(() => undefined);
    }
  }

  async function processBuffer(): Promise<void> {
    while (state !== 'done') {
      if (state === 'header') {
        if (buffered.length < 512) return;
        const header = buffered.subarray(0, 512);
        buffered = buffered.subarray(512);

        if (isZeroBlock(header)) {
          // End-of-archive markers (two zero blocks; stop cleanly on first).
          state = 'done';
          return;
        }

        const rawName = readCString(header, 0, 100);
        const mode = readOctal(header, 100, 8);
        const sizeFromHeader = readOctal(header, 124, 12);
        const typeFlag = header[156] === 0 ? '0' : String.fromCharCode(header[156]!);
        const rawLink = readCString(header, 157, 100);
        const prefix = readCString(header, 345, 155);

        const mergedPax = { ...globalPax, ...pendingPax };
        const entrySize = mergedPax['size'] !== undefined ? Number(mergedPax['size']) : sizeFromHeader;
        const combinedName = prefix.length > 0 ? `${prefix}/${rawName}` : rawName;
        const fullName = mergedPax['path'] ?? pendingLongName ?? combinedName;
        const fullLink = mergedPax['linkpath'] ?? pendingLongLink ?? rawLink;

        if (typeFlag === 'x' || typeFlag === 'g' || typeFlag === 'L' || typeFlag === 'K') {
          metaType = typeFlag;
          metaChunks = [];
          remaining = entrySize;
          padBytes = (512 - (entrySize % 512)) % 512;
          state = remaining > 0 ? 'meta' : (padBytes > 0 ? 'pad' : 'header');
          continue;
        }

        // Consume one-shot extended metadata for this real entry.
        pendingPax = {};
        pendingLongName = undefined;
        pendingLongLink = undefined;

        entriesExtracted += 1;
        if (entriesExtracted > maxEntries) {
          throw new LinuxUserlandError('EXTRACT_FAILED', `Archive exceeds max entry limit (${maxEntries})`);
        }

        const relPath = normalizeArchiveEntryPath(fullName);
        padBytes = (512 - (entrySize % 512)) % 512;

        if (relPath === '') {
          // Root directory record `.`
          remaining = entrySize;
          state = remaining > 0 ? 'data' : (padBytes > 0 ? 'pad' : 'header');
          continue;
        }

        const targetPath = resolveInside(destRoot, relPath);

        if (typeFlag === '5') {
          await mkdir(targetPath, { recursive: true });
          if (process.platform !== 'win32') {
            await chmod(targetPath, (mode || 0o755) & 0o777).catch(() => undefined);
          }
          remaining = entrySize;
          state = remaining > 0 ? 'data' : (padBytes > 0 ? 'pad' : 'header');
          continue;
        }

        if (typeFlag === '2') {
          // Symlink: keep target verbatim for guest rootfs (never follow during extraction).
          await mkdir(path.dirname(targetPath), { recursive: true });
          await unlink(targetPath).catch(() => undefined);
          try {
            await symlink(fullLink, targetPath);
          } catch (error) {
            if (process.platform !== 'win32') throw error;
            // Windows without developer mode may deny symlink creation in unit tests;
            // tests on Linux/Android exercise real symlinks.
          }
          remaining = entrySize;
          state = remaining > 0 ? 'data' : (padBytes > 0 ? 'pad' : 'header');
          continue;
        }

        if (typeFlag === '1') {
          // Hard link -> defer and materialize as copy (Android SELinux forbids link(2)).
          const targetRel = normalizeArchiveEntryPath(fullLink);
          if (targetRel !== '') {
            deferredHardLinks.push({
              linkPath: targetPath,
              targetPath: resolveInside(destRoot, targetRel),
              mode: mode || 0o644,
            });
          }
          remaining = entrySize;
          state = remaining > 0 ? 'data' : (padBytes > 0 ? 'pad' : 'header');
          continue;
        }

        if (typeFlag === '0' || typeFlag === '\0') {
          bytesExtracted += entrySize;
          if (bytesExtracted > maxBytes) {
            throw new LinuxUserlandError('EXTRACT_FAILED', `Archive exceeds max extracted size (${maxBytes} bytes)`);
          }
          await mkdir(path.dirname(targetPath), { recursive: true });
          await rm(targetPath, { force: true }).catch(() => undefined);
          activeFilePath = targetPath;
          activeFileMode = mode || 0o644;
          activeFileStream = createWriteStream(targetPath, { mode: activeFileMode & 0o777 });
          if (entrySize === 0) {
            await finishActiveFile();
            state = padBytes > 0 ? 'pad' : 'header';
          } else {
            remaining = entrySize;
            state = 'data';
          }
          continue;
        }

        // Ignore special device/fifo entries gracefully by skipping payload.
        remaining = entrySize;
        state = remaining > 0 ? 'data' : (padBytes > 0 ? 'pad' : 'header');
        continue;
      }

      if (state === 'meta') {
        if (buffered.length === 0) return;
        const take = Math.min(buffered.length, remaining);
        metaChunks.push(buffered.subarray(0, take));
        buffered = buffered.subarray(take);
        remaining -= take;
        if (remaining === 0) {
          const payload = Buffer.concat(metaChunks);
          if (metaType === 'x') {
            pendingPax = { ...pendingPax, ...parsePaxRecords(payload) };
          } else if (metaType === 'g') {
            globalPax = { ...globalPax, ...parsePaxRecords(payload) };
          } else if (metaType === 'L') {
            pendingLongName = payload.toString('utf8').replace(/\0+$/, '');
          } else if (metaType === 'K') {
            pendingLongLink = payload.toString('utf8').replace(/\0+$/, '');
          }
          state = padBytes > 0 ? 'pad' : 'header';
        }
        continue;
      }

      if (state === 'data') {
        if (buffered.length === 0) return;
        const take = Math.min(buffered.length, remaining);
        const slice = buffered.subarray(0, take);
        buffered = buffered.subarray(take);
        remaining -= take;
        if (activeFileStream !== undefined) {
          const stream = activeFileStream;
          const canContinue = stream.write(slice);
          if (!canContinue) {
            await new Promise<void>((resolve, reject) => {
              const onDrain = (): void => {
                stream.off('error', onError);
                resolve();
              };
              const onError = (err: Error): void => {
                stream.off('drain', onDrain);
                reject(err);
              };
              stream.once('drain', onDrain);
              stream.once('error', onError);
            });
          }
        }
        if (remaining === 0) {
          await finishActiveFile();
          state = padBytes > 0 ? 'pad' : 'header';
        }
        continue;
      }

      if (state === 'pad') {
        if (buffered.length < padBytes) return;
        buffered = buffered.subarray(padBytes);
        padBytes = 0;
        state = 'header';
      }
    }
  }

  const sink = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      buffered = buffered.length === 0 ? chunk : Buffer.concat([buffered, chunk]);
      void processBuffer().then(() => callback(), (err: unknown) => callback(err as Error));
    },
    flush(callback) {
      void processBuffer()
        .then(() => finishActiveFile())
        .then(async () => {
          for (const link of deferredHardLinks) {
            await mkdir(path.dirname(link.linkPath), { recursive: true });
            await rm(link.linkPath, { force: true }).catch(() => undefined);
            await copyFile(link.targetPath, link.linkPath);
            if (process.platform !== 'win32') {
              await chmod(link.linkPath, link.mode & 0o777).catch(() => undefined);
            }
          }
          callback();
        })
        .catch((err: unknown) => callback(err as Error));
    },
  });

  try {
    if (decompressor !== undefined) {
      await pipeline(source, decompressor, sink);
    } else {
      await pipeline(source, sink);
    }
  } catch (error) {
    await finishActiveFile().catch(() => undefined);
    if (error instanceof LinuxUserlandError) throw error;
    throw new LinuxUserlandError(
      'EXTRACT_FAILED',
      `Failed to extract rootfs archive: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

  return { entriesExtracted, bytesExtracted };
}
