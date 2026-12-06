/**
 * Tawcroot guest launch planner and `dsh-home/` isolation guard.
 *
 * Security invariants (Task 11 §2.1 & §3):
 * 1. `dsh-home/` (which holds `.env`, tokens, and credentials) is NEVER bind-mounted
 *    into the Linux guest, and any workspace/workdir inside or containing `dsh-home/`
 *    is rejected before spawning (`ISOLATION_VIOLATION`).
 * 2. Guest processes start via `/usr/bin/env -i` with a scrubbed guest environment
 *    (no `DSH_*`, no `LD_LIBRARY_PATH`, no `BASH_ENV`, no `*KEY|PASSWORD|SECRET|TOKEN*`).
 * 3. Only the workspace directory is bind-mounted into the guest (both at its exact
 *    canonical host path so `ctx.fs` and `ctx.shell` share one path world, and at
 *    `/workspace` for convenience), alongside minimal `/dev`, `/proc`, `/sys`,
 *    empty `/sys/fs/selinux`, and `/dev/shm`.
 * @module @dsh-instant/dsh-android-linux-userland/guest
 */

import { existsSync, lstatSync, mkdirSync, realpathSync, symlinkSync, unlinkSync } from 'node:fs';
import { posix } from 'node:path';

import { LinuxUserlandError } from './errors.js';

export const TAWCROOT_LIBRARY = 'libdsh_tawcroot.so';
export const PROOT_LIBRARY = 'libdsh_proot.so';

const SENSITIVE_ENV_RE = /KEY|PASSWORD|SECRET|TOKEN/i;
const SCRUBBED_GUEST_EXACT = new Set([
  'LD_LIBRARY_PATH',
  'LD_PRELOAD',
  'BASH_ENV',
  'ENV',
  'DSH_ANDROID_SESSION',
]);

const DEFAULT_GUEST_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';

const DEV_VIEW_DEVICES = ['null', 'zero', 'full', 'urandom', 'tty', 'ptmx', 'pts'] as const;

export interface GuestPlanInput {
  readonly launcherPath: string;
  readonly rootfsDir: string;
  readonly devViewDir: string;
  readonly workspaceRoot: string;
  readonly workdir: string;
  readonly dshHome: string;
  readonly command: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly dshEnv?: Readonly<Record<string, string>>;
}

export interface GuestLaunchPlan {
  readonly argv: readonly string[];
  readonly hostCwd: string;
  readonly guestCwd: string;
  readonly mounts: readonly string[];
  readonly hostEnv: Readonly<Record<string, string>>;
}

export interface DevViewFs {
  exists(candidate: string): boolean;
  mkdir(dir: string): void;
  lstat(candidate: string): { isSymbolicLink(): boolean } | undefined;
  unlink(candidate: string): void;
  symlink(target: string, linkPath: string): void;
}

const defaultDevViewFs: DevViewFs = {
  exists: (candidate) => existsSync(candidate),
  mkdir: (dir) => void mkdirSync(dir, { recursive: true }),
  lstat: (candidate) => {
    try {
      return lstatSync(candidate);
    } catch {
      return undefined;
    }
  },
  unlink: (candidate) => void unlinkSync(candidate),
  symlink: (target, linkPath) => void symlinkSync(target, linkPath),
};

export function canonicalizePosixPath(rawPath: string, realpath: (p: string) => string = realpathSync): string {
  if (!rawPath) {
    throw new LinuxUserlandError('ISOLATION_VIOLATION', `Path must be non-empty: ${JSON.stringify(rawPath)}`);
  }
  const normalizedInput = rawPath.replace(/\\/g, '/');
  const isWindowsDrive = process.platform === 'win32' && /^[A-Za-z]:\//.test(normalizedInput);
  if (!normalizedInput.startsWith('/') && !isWindowsDrive) {
    throw new LinuxUserlandError('ISOLATION_VIOLATION', `Path must be absolute: ${JSON.stringify(rawPath)}`);
  }
  const colonSearchStart = isWindowsDrive ? 2 : 0;
  if (normalizedInput.includes('\0') || normalizedInput.includes('\n') || normalizedInput.indexOf(':', colonSearchStart) !== -1) {
    throw new LinuxUserlandError('ISOLATION_VIOLATION', `Path contains forbidden characters: ${JSON.stringify(rawPath)}`);
  }
  if (normalizedInput === '/') {
    return '/';
  }
  try {
    const resolved = realpath(rawPath).replace(/\\/g, '/');
    return posix.normalize(resolved).replace(/\/+$/, '') || '/';
  } catch {
    return posix.normalize(normalizedInput).replace(/\/+$/, '') || '/';
  }
}

export function isPathEqualOrInside(candidate: string, ancestor: string): boolean {
  const normCand = candidate.replace(/\/+$/, '') || '/';
  const normAnc = ancestor.replace(/\/+$/, '') || '/';
  if (normAnc === '/') return true;
  return normCand === normAnc || normCand.startsWith(`${normAnc}/`);
}

/**
 * Ensures `candidatePath` neither sits inside `dshHome` nor encloses `dshHome`
 * (which would expose `dsh-home/.env` when bind-mounted into the guest).
 */
export function assertIsolatedFromDshHome(
  candidatePath: string,
  dshHome: string,
  label: string,
  realpath?: (p: string) => string,
): string {
  const canonicalCandidate = canonicalizePosixPath(candidatePath, realpath);
  const canonicalHome = canonicalizePosixPath(dshHome, realpath);
  if (canonicalCandidate === '/') {
    throw new LinuxUserlandError('ISOLATION_VIOLATION', `${label} cannot be root "/"`);
  }
  if (isPathEqualOrInside(canonicalCandidate, canonicalHome)) {
    throw new LinuxUserlandError(
      'ISOLATION_VIOLATION',
      `${label} (${canonicalCandidate}) lies inside protected dsh-home (${canonicalHome})`,
    );
  }
  if (isPathEqualOrInside(canonicalHome, canonicalCandidate)) {
    throw new LinuxUserlandError(
      'ISOLATION_VIOLATION',
      `${label} (${canonicalCandidate}) encloses protected dsh-home (${canonicalHome}) and cannot be mounted into the Linux guest`,
    );
  }
  return canonicalCandidate;
}

/**
 * Populate `dev-view/` with symlinks to host `/dev/*` and `/proc/self/fd/*`
 * required by `tawcroot` (which binds directories only).
 */
export function ensureDevView(devViewDir: string, fsImpl: DevViewFs = defaultDevViewFs): void {
  const stat = fsImpl.lstat(devViewDir);
  if (stat?.isSymbolicLink()) {
    throw new LinuxUserlandError('ISOLATION_VIOLATION', `dev-view path cannot be a symlink: ${devViewDir}`);
  }
  fsImpl.mkdir(devViewDir);

  const links: [string, string][] = [];
  for (const dev of DEV_VIEW_DEVICES) {
    const target = `/dev/${dev}`;
    if (fsImpl.exists(target)) {
      links.push([dev, target]);
    }
  }
  links.push(['random', '/dev/urandom']);
  links.push(['fd', '/proc/self/fd']);
  links.push(['stdin', '/proc/self/fd/0']);
  links.push(['stdout', '/proc/self/fd/1']);
  links.push(['stderr', '/proc/self/fd/2']);

  for (const [name, target] of links) {
    const linkPath = posix.join(devViewDir, name);
    if (fsImpl.lstat(linkPath) !== undefined) {
      fsImpl.unlink(linkPath);
    }
    fsImpl.symlink(target, linkPath);
  }
}

export function buildGuestEnv(
  explicitEnv?: Readonly<Record<string, string | undefined>>,
  dshEnv?: Readonly<Record<string, string>>,
): Record<string, string> {
  const guestEnv: Record<string, string> = {
    PATH: DEFAULT_GUEST_PATH,
    HOME: '/root',
    TMPDIR: '/tmp',
    TMP: '/tmp',
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
    TERM: 'dumb',
    NO_COLOR: '1',
    FORCE_COLOR: '0',
    PAGER: 'cat',
    GIT_PAGER: 'cat',
    SSL_CERT_FILE: '/etc/ssl/certs/ca-certificates.crt',
    DSH_LINUX_USERLAND: '1',
  };

  if (explicitEnv !== undefined) {
    for (const [key, value] of Object.entries(explicitEnv)) {
      if (value === undefined) continue;
      if (SCRUBBED_GUEST_EXACT.has(key)) continue;
      if (key.toUpperCase().startsWith('DSH_')) continue;
      if (key.toUpperCase().startsWith('PROOT_')) continue;
      if (SENSITIVE_ENV_RE.test(key)) continue;
      // Preserve guest PATH so host PATH (`runtime-env/bin`) never shadows guest `/usr/bin`.
      if (key === 'PATH') continue;
      guestEnv[key] = value;
    }
  }

  if (dshEnv !== undefined) {
    for (const [key, value] of Object.entries(dshEnv)) {
      if (SCRUBBED_GUEST_EXACT.has(key)) continue;
      if (SENSITIVE_ENV_RE.test(key)) continue;
      guestEnv[key] = value;
    }
  }

  return guestEnv;
}

/**
 * Construct a complete `tawcroot` invocation plan that binds ONLY the isolated
 * workspace and minimal virtual filesystems, keeping `dsh-home/` unreachable.
 */
export function buildTawcrootPlan(
  input: GuestPlanInput,
  realpath?: (p: string) => string,
): GuestLaunchPlan {
  const rootfs = canonicalizePosixPath(input.rootfsDir, realpath);
  const devView = canonicalizePosixPath(input.devViewDir, realpath);
  const launcher = canonicalizePosixPath(input.launcherPath, realpath);
  const workspace = assertIsolatedFromDshHome(input.workspaceRoot, input.dshHome, 'workspaceRoot', realpath);
  const workdir = assertIsolatedFromDshHome(input.workdir, input.dshHome, 'workdir', realpath);

  if (!isPathEqualOrInside(workdir, workspace)) {
    throw new LinuxUserlandError(
      'ISOLATION_VIOLATION',
      `workdir (${workdir}) must stay inside workspaceRoot (${workspace}) when running in Linux userland`,
    );
  }

  const mounts: string[] = [
    `${devView}:/dev`,
    '/proc:/proc',
    '/sys:/sys',
    `${rootfs}/var/lib/dsh-app/empty:/sys/fs/selinux`,
    `${rootfs}/var/lib/dsh-app/shm:/dev/shm`,
    `${workspace}:${workspace}`,
  ];
  if (workspace !== '/workspace') {
    mounts.push(`${workspace}:/workspace`);
  }

  const guestEnv = buildGuestEnv(input.env, input.dshEnv);
  const envAssignments = Object.keys(guestEnv)
    .sort()
    .map((key) => `${key}=${guestEnv[key]!}`);

  const argv: string[] = [launcher, '-s', '-r', rootfs];
  for (const mount of mounts) {
    argv.push('-b', mount);
  }
  // Pass workdir & command strictly as positional arguments ($1, $2) — zero shell interpolation.
  argv.push(
    '--',
    '/usr/bin/env',
    '-i',
    ...envAssignments,
    '/bin/bash',
    '-c',
    'cd -- "$1" && exec /bin/bash -c "$2"',
    '_',
    workdir,
    input.command,
  );

  // Host env handed to `tawcroot` itself must not carry LD_LIBRARY_PATH, BASH_ENV, or secrets.
  const hostEnv: Record<string, string> = {
    HOME: `${rootfs}/root`,
    TMPDIR: `${rootfs}/tmp`,
    LANG: 'C.UTF-8',
    LC_ALL: 'C.UTF-8',
  };

  return {
    argv,
    hostCwd: `${rootfs}/root`,
    guestCwd: workdir,
    mounts,
    hostEnv,
  };
}

export function resolveLauncherPath(nativeLibDir: string | undefined, exists: (p: string) => boolean = existsSync): string | undefined {
  if (!nativeLibDir) return undefined;
  const tawc = posix.join(nativeLibDir, TAWCROOT_LIBRARY);
  if (exists(tawc)) return tawc;
  return undefined;
}
