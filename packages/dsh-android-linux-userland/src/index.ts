/**
 * `@dsh-instant/dsh-android-linux-userland` — Optional Cordis plugin (Host + Client).
 *
 * Provides:
 * 1. `ctx.shell` (`LinuxUserlandShellExecutor`): runs shell commands inside an
 *    on-demand downloaded, SHA256-verified Alpine Linux arm64 rootfs via
 *    `libdsh_tawcroot.so`, mounting ONLY the workspace directory and isolating
 *    `dsh-home/` completely. Falls back transparently to the lightweight static
 *    `bash` path when no rootfs is installed or when guest mode is paused.
 * 2. Authenticated `/linux-userland/*` HTTP endpoints consumed by `src/client.js`
 *    for downloading, verifying, probing, toggling, and cleaning the rootfs.
 * @module @dsh-instant/dsh-android-linux-userland
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';

import { LinuxUserlandError } from './errors.js';
import { RootfsManager } from './rootfs.js';
import {
  LinuxUserlandShellExecutor,
  type SandboxPolicyServiceLike,
  type SandboxServiceLike,
  type SubprocessServiceLike,
} from './shell.js';

export { LinuxUserlandError, type LinuxUserlandErrorCode } from './errors.js';
export {
  PROOT_LIBRARY,
  TAWCROOT_LIBRARY,
  assertIsolatedFromDshHome,
  buildGuestEnv,
  buildTawcrootPlan,
  canonicalizePosixPath,
  ensureDevView,
  isPathEqualOrInside,
  resolveLauncherPath,
  type DevViewFs,
  type GuestLaunchPlan,
  type GuestPlanInput,
} from './guest.js';
export {
  RootfsManager,
  validateAssetUrl,
  validateSha256,
  type InstallRootfsRequest,
  type InstalledRootfsManifest,
  type RootfsManagerOptions,
  type RootfsPhase,
  type RootfsProgress,
  type RootfsStatus,
} from './rootfs.js';
export {
  LinuxUserlandShellExecutor,
  type CollectedOutput,
  type LinuxUserlandShellConfig,
  type SandboxEnforcement,
  type SandboxExecutionPolicy,
  type SandboxMode,
  type SandboxPolicyServiceLike,
  type SandboxServiceLike,
  type ShellExecRequest,
  type ShellExecSpec,
  type ShellExecution,
  type ShellExpiryPolicy,
  type ShellProcess,
  type ShellProcessRead,
  type ShellRunResult,
  type ShellSandboxInfo,
  type SubprocessHandle,
  type SubprocessOutcome,
  type SubprocessOutputRead,
  type SubprocessOutputReader,
  type SubprocessServiceLike,
} from './shell.js';
export {
  detectCompression,
  extractTarArchive,
  normalizeArchiveEntryPath,
  type ArchiveCompression,
  type ExtractTarOptions,
  type ExtractTarResult,
} from './tar.js';

export const name = 'android-linux-userland';

export const inject = ['subprocess', 'sandbox', 'sandboxPolicy'] as const;

const MAX_JSON_BODY_BYTES = 64 * 1024;

export interface WebServerLike {
  register(route: {
    readonly kind: 'exact';
    readonly path: string;
    readonly auth: 'required';
    readonly handler: (req: IncomingMessage, res: ServerResponse) => Promise<void> | void;
  }): () => void;
}

export interface LinuxUserlandPluginContext {
  readonly subprocess: SubprocessServiceLike;
  readonly sandbox: SandboxServiceLike;
  readonly sandboxPolicy: SandboxPolicyServiceLike;
  readonly webServer?: WebServerLike;
  provide?(serviceName: string, value: unknown): unknown;
  set?(serviceName: string, value: unknown): unknown;
  get?(serviceName: string): unknown;
  effect?(callback: () => (() => void | Promise<void>) | void, label?: string): () => void;
  inject?(deps: readonly string[], callback: (scope: LinuxUserlandPluginContext) => void): void;
  logger?: {
    info?(message: string): void;
    warn?(message: string): void;
  };
}

export interface Config {
  readonly rootDir?: string;
  readonly dshHome?: string;
  readonly nativeLibDir?: string;
  readonly abi?: string;
  readonly defaultAssetUrl?: string;
  readonly defaultAssetSha256?: string;
  readonly defaultAssetVersion?: string;
  readonly defaultAssetDistro?: string;
  readonly timeoutMs?: number;
  readonly maxTimeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

function resolveDshHome(config: Config, env: NodeJS.ProcessEnv): string {
  if (config.dshHome) return config.dshHome;
  if (env['DSH_HOME']) return env['DSH_HOME'];
  if (env['DSH_APP_FILES_DIR']) return path.posix.join(env['DSH_APP_FILES_DIR'], 'dsh-home');
  return path.join(process.cwd(), 'dsh-home');
}

function resolveRootfsDir(config: Config, dshHome: string, env: NodeJS.ProcessEnv): string {
  if (config.rootDir) return config.rootDir;
  if (env['DSH_APP_FILES_DIR']) return path.posix.join(env['DSH_APP_FILES_DIR'], 'linux-userland');
  const appData = path.dirname(dshHome);
  return path.join(appData, 'linux-userland');
}

function registerService(ctx: LinuxUserlandPluginContext, serviceName: string, value: unknown): void {
  if (typeof ctx.provide === 'function') {
    ctx.provide(serviceName, value);
    return;
  }
  if (typeof ctx.set === 'function') {
    ctx.set(serviceName, value);
  }
}

export function apply(ctx: LinuxUserlandPluginContext, config: Config = {}): void {
  const env = process.env;
  const dshHome = resolveDshHome(config, env);
  const rootDir = resolveRootfsDir(config, dshHome, env);
  const nativeLibDir = config.nativeLibDir ?? env['DSH_NATIVE_LIB_DIR'];

  const manager = new RootfsManager({
    rootDir,
    ...(nativeLibDir === undefined ? {} : { nativeLibDir }),
    ...(config.abi === undefined ? {} : { abi: config.abi }),
    ...(config.defaultAssetUrl === undefined ? {} : { defaultAssetUrl: config.defaultAssetUrl }),
    ...(config.defaultAssetSha256 === undefined ? {} : { defaultAssetSha256: config.defaultAssetSha256 }),
    ...(config.defaultAssetVersion === undefined ? {} : { defaultAssetVersion: config.defaultAssetVersion }),
    ...(config.defaultAssetDistro === undefined ? {} : { defaultAssetDistro: config.defaultAssetDistro }),
    ...(config.fetchImpl === undefined ? {} : { fetchImpl: config.fetchImpl }),
  });

  const executor = new LinuxUserlandShellExecutor({
    subprocess: ctx.subprocess,
    sandbox: ctx.sandbox,
    sandboxPolicy: ctx.sandboxPolicy,
    rootfs: manager,
    config: {
      dshHome,
      ...(config.timeoutMs === undefined ? {} : { timeoutMs: config.timeoutMs }),
      ...(config.maxTimeoutMs === undefined ? {} : { maxTimeoutMs: config.maxTimeoutMs }),
    },
  });

  registerService(ctx, 'shell', executor);
  registerService(ctx, 'linuxUserland', manager);

  const status = manager.getStatus();
  ctx.logger?.info?.(
    `android-linux-userland: mounted (active=${status.active}, installed=${status.installed}, launcher=${status.launcherAvailable})`,
  );

  const wireRoutes = (webServer: WebServerLike): (() => void) => {
    const routes: readonly {
      readonly method: 'GET' | 'POST';
      readonly path: string;
      readonly run: (body: Record<string, unknown>) => Promise<unknown>;
    }[] = [
      {
        method: 'GET',
        path: '/linux-userland/status',
        run: async () => ({ status: manager.getStatus() }),
      },
      {
        method: 'POST',
        path: '/linux-userland/install',
        run: async (body) => {
          const url = typeof body['url'] === 'string' && body['url'].trim() !== ''
            ? body['url'].trim()
            : manager.getStatus().defaultAsset.url;
          const sha256 = typeof body['sha256'] === 'string' && body['sha256'].trim() !== ''
            ? body['sha256'].trim()
            : manager.getStatus().defaultAsset.sha256;
          const next = await manager.install({
            url,
            sha256,
            ...(typeof body['version'] === 'string' ? { version: body['version'] } : {}),
            ...(typeof body['distro'] === 'string' ? { distro: body['distro'] } : {}),
            ...(typeof body['allowLoopbackHttp'] === 'boolean'
              ? { allowLoopbackHttp: body['allowLoopbackHttp'] }
              : {}),
          });
          return { status: next };
        },
      },
      {
        method: 'POST',
        path: '/linux-userland/toggle',
        run: async (body) => {
          if (typeof body['enabled'] !== 'boolean') {
            throw new LinuxUserlandError('INVALID_REQUEST', 'enabled must be a boolean');
          }
          return { status: await manager.setEnabled(body['enabled']) };
        },
      },
      {
        method: 'POST',
        path: '/linux-userland/clean',
        run: async () => manager.clean(),
      },
      {
        method: 'POST',
        path: '/linux-userland/probe',
        run: async () => {
          const spec = executor.resolve({
            command: 'printf "uname=%s\\n" "$(uname -a)"; printf "python=%s\\n" "$(python3 --version 2>&1 || echo missing)"; printf "git=%s\\n" "$(git --version 2>&1 || echo missing)"',
            timeoutMs: 15_000,
          });
          const execHandle = await executor.execute(spec);
          const result = await execHandle.result();
          return {
            guestActive: manager.isGuestActive(),
            exitCode: result.exitCode,
            stdout: result.stdout.text,
            stderr: result.stderr.text,
          };
        },
      },
    ];

    const disposers = routes.map((route) =>
      webServer.register({
        kind: 'exact',
        path: route.path,
        auth: 'required',
        handler: async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
          if ((req.method ?? 'GET') !== route.method) {
            res.statusCode = 405;
            res.setHeader('allow', route.method);
            res.end();
            return;
          }
          try {
            const body = route.method === 'POST' ? await readJsonBody(req) : {};
            const payload = await route.run(body);
            sendJson(res, 200, { ok: true, ...(isPlainObject(payload) ? payload : { data: payload }) });
          } catch (error) {
            const code = error instanceof LinuxUserlandError ? error.code : 'LINUX_USERLAND_ERROR';
            const statusCode =
              code === 'INVALID_REQUEST' || code === 'INVALID_URL' || code === 'INVALID_SHA256' ? 400 : 200;
            sendJson(res, statusCode, {
              ok: false,
              code,
              message: error instanceof Error ? error.message : String(error),
            });
          }
        },
      }),
    );

    return () => {
      for (const dispose of disposers) dispose();
    };
  };

  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (scope) => {
      const ws = scope.webServer;
      if (ws === undefined) return;
      scope.effect?.(() => wireRoutes(ws), 'android-linux-userland: routes');
    });
  } else {
    const ws = typeof ctx.get === 'function' ? (ctx.get('webServer') as WebServerLike | undefined) : ctx.webServer;
    if (ws !== undefined) {
      if (typeof ctx.effect === 'function') {
        ctx.effect(() => wireRoutes(ws), 'android-linux-userland: routes');
      } else {
        wireRoutes(ws);
      }
    }
  }
}

export default apply;

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', 'no-store');
  res.end(JSON.stringify(value));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    total += buf.length;
    if (total > MAX_JSON_BODY_BYTES) {
      throw new LinuxUserlandError('INVALID_REQUEST', 'request body exceeds maximum allowed size');
    }
    chunks.push(buf);
  }
  if (chunks.length === 0) return {};
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (text.length === 0) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new LinuxUserlandError('INVALID_REQUEST', 'request body is not valid JSON');
  }
  if (!isPlainObject(parsed)) {
    throw new LinuxUserlandError('INVALID_REQUEST', 'request body must be a JSON object');
  }
  return parsed;
}
