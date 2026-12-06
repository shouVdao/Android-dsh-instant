import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import zlib from 'node:zlib';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  LinuxUserlandError,
  LinuxUserlandShellExecutor,
  RootfsManager,
  apply,
  assertIsolatedFromDshHome,
  buildGuestEnv,
  buildTawcrootPlan,
  ensureDevView,
  extractTarArchive,
  normalizeArchiveEntryPath,
  validateAssetUrl,
  validateSha256,
  type DevViewFs,
  type SubprocessHandle,
  type SubprocessServiceLike,
} from '../src/index.js';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'dsh-linux-userland-'): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

/** Build a minimal POSIX USTAR tar buffer in memory for deterministic tests. */
function makeTarBuffer(
  entries: readonly {
    name: string;
    type?: '0' | '1' | '2' | '5';
    content?: Buffer | string;
    linkname?: string;
    mode?: number;
  }[],
): Buffer {
  const blocks: Buffer[] = [];
  for (const entry of entries) {
    const header = Buffer.alloc(512, 0);
    const data =
      entry.content === undefined
        ? Buffer.alloc(0)
        : Buffer.isBuffer(entry.content)
          ? entry.content
          : Buffer.from(entry.content, 'utf8');
    const type = entry.type ?? '0';
    const mode = (entry.mode ?? (type === '5' ? 0o755 : 0o644)).toString(8).padStart(7, '0');
    const size = (type === '0' ? data.length : 0).toString(8).padStart(11, '0');

    header.write(entry.name, 0, Math.min(100, Buffer.byteLength(entry.name)), 'utf8');
    header.write(`${mode}\0`, 100, 8, 'ascii');
    header.write('0000000\0', 108, 8, 'ascii');
    header.write('0000000\0', 116, 8, 'ascii');
    header.write(`${size}\0`, 124, 12, 'ascii');
    header.write('00000000000\0', 136, 12, 'ascii');
    header.fill(0x20, 148, 156); // checksum placeholder
    header.write(type, 156, 1, 'ascii');
    if (entry.linkname) {
      header.write(entry.linkname, 157, Math.min(100, Buffer.byteLength(entry.linkname)), 'utf8');
    }
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');

    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += header[i]!;
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
    blocks.push(header);

    if (type === '0' && data.length > 0) {
      blocks.push(data);
      const rem = data.length % 512;
      if (rem !== 0) blocks.push(Buffer.alloc(512 - rem, 0));
    }
  }
  blocks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(blocks);
}

function makeFakeRootfsTarZst(): { archive: Buffer; sha256: string } {
  const tar = makeTarBuffer([
    { name: 'bin', type: '5', mode: 0o755 },
    { name: 'bin/bash', type: '0', content: '#!/bin/sh\necho fake-bash\n', mode: 0o755 },
    { name: 'usr', type: '5', mode: 0o755 },
    { name: 'usr/bin', type: '5', mode: 0o755 },
    { name: 'usr/bin/env', type: '0', content: '#!/bin/sh\n', mode: 0o755 },
    { name: 'usr/bin/python3', type: '0', content: 'Python 3.12.9\n', mode: 0o755 },
    { name: 'usr/bin/python', type: '1', linkname: 'usr/bin/python3', mode: 0o755 },
    { name: 'etc', type: '5', mode: 0o755 },
    { name: 'etc/os-release', type: '0', content: 'ID=alpine\nVERSION_ID=3.21.3\n' },
  ]);
  const zst = zlib.zstdCompressSync(tar);
  const sha256 = createHash('sha256').update(zst).digest('hex');
  return { archive: zst, sha256 };
}

function makeStreamingFetch(body: Buffer, status = 200): typeof fetch {
  return (async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const half = Math.max(1, Math.floor(body.length / 2));
        controller.enqueue(body.subarray(0, half));
        if (half < body.length) controller.enqueue(body.subarray(half));
        controller.close();
      },
    });
    return new Response(stream, {
      status,
      headers: { 'content-length': String(body.length) },
    });
  }) as typeof fetch;
}

describe('tar extraction & safety', () => {
  it('extracts .tar.zst and materializes hard links as regular copies', async () => {
    const dir = makeTempDir();
    const { archive } = makeFakeRootfsTarZst();
    const archivePath = path.join(dir, 'rootfs.tar.zst');
    const destDir = path.join(dir, 'out');
    writeFileSync(archivePath, archive);

    const res = await extractTarArchive({ archivePath, destDir });
    expect(res.entriesExtracted).toBeGreaterThanOrEqual(8);
    expect(readFileSync(path.join(destDir, 'etc', 'os-release'), 'utf8')).toContain('ID=alpine');
    expect(readFileSync(path.join(destDir, 'usr', 'bin', 'python'), 'utf8')).toBe('Python 3.12.9\n');
  });

  it('rejects path traversal entries before writing outside staging', async () => {
    const dir = makeTempDir();
    const maliciousTar = makeTarBuffer([
      { name: '../escaped.txt', type: '0', content: 'evil' },
    ]);
    const archivePath = path.join(dir, 'evil.tar');
    const destDir = path.join(dir, 'staging');
    writeFileSync(archivePath, maliciousTar);

    await expect(extractTarArchive({ archivePath, destDir })).rejects.toMatchObject({
      code: 'TAR_PATH_TRAVERSAL',
    });
    expect(existsSync(path.join(dir, 'escaped.txt'))).toBe(false);
    expect(() => normalizeArchiveEntryPath('a/../../b')).toThrow(LinuxUserlandError);
    expect(() => normalizeArchiveEntryPath('foo\0bar')).toThrow(LinuxUserlandError);
  });
});

describe('guest launch plan & dsh-home isolation', () => {
  const dshHome = '/data/user/0/dev.dshinstant.app/files/dsh-home';
  const workspace = '/data/user/0/dev.dshinstant.app/files/workspaces/default';

  it('rejects mounting dsh-home, its children, or any ancestor containing it', () => {
    expect(() => assertIsolatedFromDshHome(dshHome, dshHome, 'workspace')).toThrow(/protected dsh-home/);
    expect(() => assertIsolatedFromDshHome(`${dshHome}/.env`, dshHome, 'workspace')).toThrow(/protected dsh-home/);
    expect(() =>
      assertIsolatedFromDshHome('/data/user/0/dev.dshinstant.app/files', dshHome, 'workspace'),
    ).toThrow(/encloses protected dsh-home/);
    expect(() => assertIsolatedFromDshHome('/', dshHome, 'workspace')).toThrow(/cannot be root/);
    expect(assertIsolatedFromDshHome(workspace, dshHome, 'workspace')).toBe(workspace);
  });

  it('builds a tawcroot plan that mounts only workspace + virtual fs and scrubs secrets', () => {
    const plan = buildTawcrootPlan({
      launcherPath: '/data/app/lib/arm64/libdsh_tawcroot.so',
      rootfsDir: '/data/user/0/dev.dshinstant.app/files/linux-userland/current',
      devViewDir: '/data/user/0/dev.dshinstant.app/files/linux-userland/dev-view',
      workspaceRoot: workspace,
      workdir: `${workspace}/proj`,
      dshHome,
      command: 'python3 --version && git --version',
      env: {
        CUSTOM_FLAG: '1',
        DEEPSEEK_API_KEY: 'sk-secret',
        DSH_ANDROID_SESSION: 'session-secret',
        LD_LIBRARY_PATH: '/data/app/lib/arm64',
        BASH_ENV: '/data/user/0/dev.dshinstant.app/files/runtime/bash_env.sh',
        PATH: '/host/runtime-env/bin',
      },
    });

    expect(plan.argv[0]).toBe('/data/app/lib/arm64/libdsh_tawcroot.so');
    expect(plan.argv).toContain('-r');
    expect(plan.argv).toContain('/data/user/0/dev.dshinstant.app/files/linux-userland/current');
    expect(plan.mounts).toContain(`${workspace}:${workspace}`);
    expect(plan.mounts).toContain(`${workspace}:/workspace`);
    expect(plan.mounts.some((m) => m.includes('dsh-home'))).toBe(false);
    expect(plan.argv.join(' ')).not.toContain('sk-secret');
    expect(plan.argv.join(' ')).not.toContain('session-secret');
    expect(plan.argv.join(' ')).not.toContain('LD_LIBRARY_PATH=');
    expect(plan.argv.join(' ')).not.toContain('BASH_ENV=');
    expect(plan.argv.join(' ')).toContain('CUSTOM_FLAG=1');
    expect(plan.argv.join(' ')).toContain('PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin');
    expect(plan.argv[plan.argv.length - 2]).toBe(`${workspace}/proj`);
    expect(plan.argv[plan.argv.length - 1]).toBe('python3 --version && git --version');
  });

  it('scrubs sensitive env variables in buildGuestEnv', () => {
    const env = buildGuestEnv(
      {
        SAFE_VAR: 'ok',
        AUTH_TOKEN: 'drop',
        MY_PASSWORD: 'drop',
        DSH_HOME: '/drop',
      },
      { DSH_SESSION_ID: 'sess-1', DSH_SECRET_TOKEN: 'drop' },
    );
    expect(env['SAFE_VAR']).toBe('ok');
    expect(env['DSH_SESSION_ID']).toBe('sess-1');
    expect(env['AUTH_TOKEN']).toBeUndefined();
    expect(env['MY_PASSWORD']).toBeUndefined();
    expect(env['DSH_HOME']).toBeUndefined();
    expect(env['DSH_SECRET_TOKEN']).toBeUndefined();
  });

  it('populates dev-view symlinks and refuses a symlinked dev-view directory', () => {
    const links = new Map<string, string>();
    const fsStub: DevViewFs = {
      exists: (p) => p === '/dev/null' || p === '/dev/urandom',
      mkdir: () => undefined,
      lstat: (p) => (links.has(p) ? { isSymbolicLink: () => true } : undefined),
      unlink: (p) => void links.delete(p),
      symlink: (target, linkPath) => void links.set(linkPath, target),
    };
    ensureDevView('/tmp/dev-view', fsStub);
    expect(links.get('/tmp/dev-view/null')).toBe('/dev/null');
    expect(links.get('/tmp/dev-view/random')).toBe('/dev/urandom');
    expect(links.get('/tmp/dev-view/fd')).toBe('/proc/self/fd');

    const badFs: DevViewFs = {
      ...fsStub,
      lstat: (p) => (p === '/tmp/dev-view' ? { isSymbolicLink: () => true } : undefined),
    };
    expect(() => ensureDevView('/tmp/dev-view', badFs)).toThrow(/cannot be a symlink/);
  });
});

describe('RootfsManager download, mandatory SHA-256, atomic install, and cleanup', () => {
  it('enforces HTTPS URLs and 64-hex SHA-256', () => {
    expect(() => validateAssetUrl('http://example.com/rootfs.tar.zst')).toThrow(/https:\/\//);
    expect(() => validateAssetUrl('file:///sdcard/rootfs.tar.zst')).toThrow(/https:\/\//);
    expect(() => validateAssetUrl('https://user:pass@example.com/rootfs.tar.zst')).toThrow(/credentials/);
    expect(validateAssetUrl('https://github.com/org/repo/releases/download/v1/rootfs.tar.zst').protocol).toBe('https:');
    expect(() => validateAssetUrl('http://127.0.0.1:8080/rootfs.tar.zst', false)).toThrow(/https:\/\//);
    expect(validateAssetUrl('http://127.0.0.1:8080/rootfs.tar.zst', true).hostname).toBe('127.0.0.1');

    expect(() => validateSha256('')).toThrow(LinuxUserlandError);
    expect(() => validateSha256('abc123')).toThrow(LinuxUserlandError);
    expect(validateSha256('A'.repeat(64))).toBe('a'.repeat(64));
  });

  it('rejects a 1-byte tampered archive immediately, deletes .part, and never extracts', async () => {
    const dir = makeTempDir();
    const { archive, sha256 } = makeFakeRootfsTarZst();
    const tampered = Buffer.from(archive);
    const flipIdx = Math.floor(tampered.length / 2);
    tampered[flipIdx] = (tampered[flipIdx] ?? 0) ^ 0x01;

    const manager = new RootfsManager({
      rootDir: path.join(dir, 'linux-userland'),
      fetchImpl: makeStreamingFetch(tampered),
    });

    await expect(
      manager.install({
        url: 'https://example.com/linux-userland-rootfs-arm64.tar.zst',
        sha256,
      }),
    ).rejects.toMatchObject({ code: 'SHA256_MISMATCH' });

    expect(manager.isInstalled()).toBe(false);
    expect(existsSync(manager.currentDir)).toBe(false);
    const tmpFiles = existsSync(manager.tmpDir) ? readdirSync(manager.tmpDir) : [];
    expect(tmpFiles).toHaveLength(0);
  });

  it('downloads, verifies SHA-256, extracts atomically, toggles, and cleans storage', async () => {
    const dir = makeTempDir();
    const nativeLibDir = path.join(dir, 'native');
    mkdirSync(nativeLibDir, { recursive: true });
    writeFileSync(path.join(nativeLibDir, 'libdsh_tawcroot.so'), 'ELF');

    const { archive, sha256 } = makeFakeRootfsTarZst();
    const manager = new RootfsManager({
      rootDir: path.join(dir, 'linux-userland'),
      nativeLibDir,
      fetchImpl: makeStreamingFetch(archive),
    });

    expect(manager.getStatus().phase).toBe('not_installed');
    expect(manager.isGuestActive()).toBe(false);

    const installed = await manager.install({
      url: 'https://example.com/linux-userland-rootfs-arm64.tar.zst',
      sha256,
      version: '3.21.3',
      distro: 'alpine',
    });

    expect(installed.phase).toBe('ready');
    expect(installed.installed).toBe(true);
    expect(installed.active).toBe(true);
    expect(installed.manifest?.sha256).toBe(sha256);
    expect(installed.diskBytes).toBeGreaterThan(0);

    const paused = await manager.setEnabled(false);
    expect(paused.active).toBe(false);
    expect(paused.installed).toBe(true);

    const cleaned = await manager.clean();
    expect(cleaned.freedBytes).toBeGreaterThan(0);
    expect(cleaned.status.installed).toBe(false);
    expect(cleaned.status.phase).toBe('not_installed');
    expect(existsSync(manager.currentDir)).toBe(false);
  });
});

describe('LinuxUserlandShellExecutor & plugin integration', () => {
  function makeSubprocessSpy(stdoutText = 'ok\n') {
    const spawns: Parameters<SubprocessServiceLike['spawn']>[0][] = [];
    const service: SubprocessServiceLike = {
      spawn(spec) {
        spawns.push(spec);
        const handle: SubprocessHandle = {
          collected: {
            stdout: {
              readFrom: (offset) => ({
                text: stdoutText.slice(offset),
                nextOffset: stdoutText.length,
                lossy: false,
              }),
            },
            stderr: {
              readFrom: () => ({ text: '', nextOffset: 0, lossy: false }),
            },
          },
          done: Promise.resolve({ exitCode: 0, signal: null }),
          terminate: vi.fn(),
        };
        return handle;
      },
    };
    return { service, spawns };
  }

  it('falls back to lightweight static bash when rootfs is not installed, then routes to tawcroot once ready', async () => {
    const dir = makeTempDir();
    const nativeLibDir = path.join(dir, 'native');
    mkdirSync(nativeLibDir, { recursive: true });
    writeFileSync(path.join(nativeLibDir, 'libdsh_tawcroot.so'), 'ELF');

    const { archive, sha256 } = makeFakeRootfsTarZst();
    const manager = new RootfsManager({
      rootDir: path.join(dir, 'linux-userland'),
      nativeLibDir,
      fetchImpl: makeStreamingFetch(archive),
    });

    const { service: subprocess, spawns } = makeSubprocessSpy('Python 3.12.9\n');
    const confineSpy = vi.fn(async (argv: readonly string[]) => ({
      argv: ['/native/landlock-run', '--', ...argv],
      enforcement: 'partial' as const,
      denialSignatures: [],
    }));

    const workspaceRoot = '/data/user/0/dev.dshinstant.app/files/workspaces/default';
    const dshHome = '/data/user/0/dev.dshinstant.app/files/dsh-home';

    const executor = new LinuxUserlandShellExecutor({
      subprocess,
      sandbox: { confine: confineSpy },
      sandboxPolicy: {
        defaultMode: 'workspace-write',
        resolve: () => ({ mode: 'workspace-write', workspaceRoot }),
      },
      rootfs: manager,
      config: { dshHome, cwd: workspaceRoot },
    });

    // 1. Before rootfs download -> lightweight static bash via sandbox.confine
    const spec1 = executor.resolve({ command: 'echo hello', workdir: workspaceRoot });
    const exec1 = await executor.execute(spec1);
    const res1 = await exec1.result();
    expect(res1.exitCode).toBe(0);
    expect(confineSpy).toHaveBeenCalledTimes(1);
    expect(spawns[0]?.argv).toEqual(['/native/landlock-run', '--', 'bash', '-c', 'echo hello']);

    // 2. Install rootfs -> routes to libdsh_tawcroot.so
    await manager.install({
      url: 'https://example.com/linux-userland-rootfs-arm64.tar.zst',
      sha256,
    });
    const spec2 = executor.resolve({ command: 'python3 --version', workdir: workspaceRoot });
    const exec2 = await executor.execute(spec2);
    const res2 = await exec2.result();
    expect(res2.exitCode).toBe(0);
    expect(res2.sandbox?.enforcement).toBe('full');
    expect(spawns[1]?.argv[0]).toContain('libdsh_tawcroot.so');
    expect(spawns[1]?.argv).toContain('python3 --version');

    // 3. Reject workdir inside dsh-home
    const badSpec = executor.resolve({
      command: 'cat .env',
      workdir: dshHome,
      sandboxPolicy: { mode: 'workspace-write', workspaceRoot: dshHome },
    });
    await expect(executor.execute(badSpec)).rejects.toMatchObject({ code: 'ISOLATION_VIOLATION' });

    // 4. Clean rootfs -> immediately falls back to lightweight static bash
    await manager.clean();
    const spec3 = executor.resolve({ command: 'echo back-to-light', workdir: workspaceRoot });
    await (await executor.execute(spec3)).result();
    expect(confineSpy).toHaveBeenCalledTimes(2);
    expect(spawns[2]?.argv).toEqual(['/native/landlock-run', '--', 'bash', '-c', 'echo back-to-light']);
  });

  it('apply() registers ctx.shell, ctx.linuxUserland, and authenticated /linux-userland/* routes', () => {
    const dir = makeTempDir();
    const provided = new Map<string, unknown>();
    const registeredPaths: string[] = [];
    const { service: subprocess } = makeSubprocessSpy();

    apply(
      {
        subprocess,
        sandbox: {
          confine: async (argv) => ({ argv, enforcement: 'partial', denialSignatures: [] }),
        },
        sandboxPolicy: {
          defaultMode: 'workspace-write',
          resolve: () => ({ mode: 'workspace-write', workspaceRoot: dir }),
        },
        webServer: {
          register(route) {
            expect(route.auth).toBe('required');
            registeredPaths.push(route.path);
            return () => undefined;
          },
        },
        provide(k, v) {
          provided.set(k, v);
        },
        effect(fn) {
          fn();
          return () => undefined;
        },
      },
      {
        rootDir: path.join(dir, 'linux-userland'),
        dshHome: path.join(dir, 'dsh-home'),
      },
    );

    expect(provided.has('shell')).toBe(true);
    expect(provided.has('linuxUserland')).toBe(true);
    expect(registeredPaths).toEqual([
      '/linux-userland/status',
      '/linux-userland/install',
      '/linux-userland/toggle',
      '/linux-userland/clean',
      '/linux-userland/probe',
    ]);
  });

  it('client.js registers main and sidebar.panellist slots via __ModuleLoader__', () => {
    const source = readFileSync(path.join(import.meta.dirname, '..', 'src', 'client.js'), 'utf8');
    let loaded: { id: string; factory: (req: (id: string) => unknown) => { inject: string[]; apply: (ctx: unknown) => void } } | undefined;
    const sandbox = {
      window: {
        __ModuleLoader__: {
          load(entry: typeof loaded) {
            loaded = entry;
          },
        },
      },
    };
    vm.runInNewContext(source, sandbox);
    expect(loaded?.id).toBe('@dsh-instant/dsh-android-linux-userland');

    const mod = loaded!.factory(() => ({
      createElement: () => null,
      useState: () => [null, () => undefined],
      useEffect: () => undefined,
      useCallback: (fn: unknown) => fn,
    }));
    const slots: unknown[] = [];
    mod.apply({
      slots: {
        register(meta: unknown) {
          slots.push(meta);
          return () => undefined;
        },
        inject(_name: string, cb: () => void) {
          cb();
        },
      },
    });
    expect(slots).toHaveLength(2);
    expect(slots[0]).toMatchObject({ name: 'main', key: 'dsh-android-linux-userland' });
    expect(slots[1]).toMatchObject({ name: 'sidebar.panellist', id: 'dsh-android-linux-userland' });
  });
});
