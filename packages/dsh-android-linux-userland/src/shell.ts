/**
 * `ctx.shell` Service Provider for `@dsh-instant/dsh-android-linux-userland`.
 *
 * Implements the upstream `@deepseek-ai/dsh-shell` contract structurally (zero
 * `@deepseek-ai/*` runtime imports so out-of-tree plugins stay decoupled from
 * upstream internals) on top of `ctx.subprocess`, `ctx.sandbox`, and
 * `ctx.sandboxPolicy`:
 *
 * - When the verified Linux rootfs is installed, enabled, and `libdsh_tawcroot.so`
 *   is present, commands run inside the isolated Linux guest via `tawcroot`
 *   (with ONLY the workspace directory bind-mounted — `dsh-home/` is never
 *   mounted and is invisible inside the guest).
 * - When the rootfs is not yet downloaded, paused, or cleaned, commands
 *   transparently fall back to the lightweight static `bash -c` path through
 *   `ctx.sandbox` + `ctx.subprocess`, preserving exact Task 07 behavior.
 * @module @dsh-instant/dsh-android-linux-userland/shell
 */

import { LinuxUserlandError } from './errors.js';
import { buildTawcrootPlan, ensureDevView } from './guest.js';
import type { RootfsManager } from './rootfs.js';

export type SandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access';
export type SandboxEnforcement = 'full' | 'partial';
export type ShellExpiryPolicy = 'kill' | 'none';

export interface SandboxExecutionPolicy {
  readonly mode: SandboxMode;
  readonly workspaceRoot?: string;
  readonly additionalWritableRoots?: readonly string[];
}

export interface ShellExecRequest {
  readonly command: string;
  readonly workdir?: string;
  readonly timeoutMs?: number;
  readonly onExpiry?: ShellExpiryPolicy;
  readonly stdoutMaxBytes?: number;
  readonly signal?: AbortSignal;
  readonly stdin?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly dshEnv?: Readonly<Record<string, string>>;
  readonly sandboxPolicy?: SandboxExecutionPolicy;
}

export interface ShellExecSpec {
  readonly command: string;
  readonly workdir: string;
  readonly timeoutMs: number;
  readonly onExpiry: ShellExpiryPolicy;
  readonly stdoutMaxBytes: number;
  readonly signal?: AbortSignal;
  readonly stdin?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly dshEnv?: Readonly<Record<string, string>>;
  readonly sandboxPolicy?: SandboxExecutionPolicy;
}

export interface CollectedOutput {
  readonly text: string;
  readonly truncated: boolean;
  readonly spillPath?: string;
}

export interface ShellSandboxInfo {
  readonly mode: SandboxMode;
  readonly denied: boolean;
  readonly enforcement?: SandboxEnforcement;
  readonly runnerFailed?: boolean;
}

export interface ShellRunResult {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly timeoutMs: number;
  readonly stdout: CollectedOutput;
  readonly stderr: CollectedOutput;
  readonly sandbox?: ShellSandboxInfo;
}

export interface ShellProcessRead {
  readonly text: string;
  readonly truncated: boolean;
  readonly spillPath?: string;
}

export interface ShellProcess {
  readonly status: 'running' | 'exited' | 'killed';
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly done: Promise<void>;
  sandbox?: ShellSandboxInfo;
  readOutput(): ShellProcessRead;
  kill(): void;
}

export interface ShellExecution {
  readonly process: ShellProcess;
  result(): Promise<ShellRunResult>;
}

export interface SubprocessOutputRead {
  readonly text: string;
  readonly nextOffset: number;
  readonly lossy: boolean;
  readonly spillPath?: string;
}

export interface SubprocessOutputReader {
  readFrom(fromByte: number): SubprocessOutputRead;
}

export interface SubprocessOutcome {
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
}

export interface SubprocessHandle {
  readonly collected: {
    readonly stdout?: SubprocessOutputReader;
    readonly stderr?: SubprocessOutputReader;
  };
  readonly done: Promise<SubprocessOutcome>;
  terminate(): void;
  waitForExit?(signal?: AbortSignal): Promise<boolean>;
}

export interface SubprocessServiceLike {
  spawn(spec: {
    readonly argv: readonly string[];
    readonly cwd: string;
    readonly stdio: {
      readonly stdin: 'ignore' | { readonly data: string };
      readonly stdout: { readonly maxBytes: number; readonly spill?: { readonly maxBytes: number } };
      readonly stderr: { readonly maxBytes: number; readonly spill?: { readonly maxBytes: number } };
    };
    readonly graceMs: number;
    readonly signal?: AbortSignal;
    readonly env?: NodeJS.ProcessEnv;
  }): SubprocessHandle;
}

export interface SandboxServiceLike {
  confine(
    argv: readonly string[],
    policy: SandboxExecutionPolicy,
    signal?: AbortSignal,
  ): Promise<{
    readonly argv: readonly string[];
    readonly enforcement: SandboxEnforcement;
    readonly denialSignatures: readonly string[];
    readonly runnerFailureRules?: readonly unknown[];
  }>;
}

export interface SandboxPolicyServiceLike {
  readonly defaultMode: SandboxMode;
  resolve(): SandboxExecutionPolicy;
}

export interface LinuxUserlandShellConfig {
  readonly cwd?: string;
  readonly timeoutMs?: number;
  readonly maxTimeoutMs?: number;
  readonly maxOutputBytes?: number;
  readonly maxSpillBytes?: number;
  readonly graceMs?: number;
  readonly dshHome: string;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_MAX_TIMEOUT_MS = 600_000;
const DEFAULT_MAX_OUTPUT_BYTES = 64_000;
const DEFAULT_MAX_SPILL_BYTES = 64 * 1024 * 1024;
const DEFAULT_GRACE_MS = 3_000;

const LIGHTWEIGHT_ENV_OVERRIDES: Record<string, string> = {
  NO_COLOR: '1',
  TERM: 'dumb',
  PAGER: 'cat',
  GIT_PAGER: 'cat',
};

function finalOutput(reader: SubprocessOutputReader): CollectedOutput {
  const read = reader.readFrom(0);
  return {
    text: read.text,
    truncated: read.lossy,
    ...(read.spillPath !== undefined ? { spillPath: read.spillPath } : {}),
  };
}

export class LinuxUserlandShellExecutor {
  private readonly subprocess: SubprocessServiceLike;
  private readonly sandbox: SandboxServiceLike;
  private readonly sandboxPolicy: SandboxPolicyServiceLike;
  private readonly rootfs: RootfsManager;
  private readonly config: Required<Omit<LinuxUserlandShellConfig, 'cwd'>> & { readonly cwd?: string };

  constructor(deps: {
    readonly subprocess: SubprocessServiceLike;
    readonly sandbox: SandboxServiceLike;
    readonly sandboxPolicy: SandboxPolicyServiceLike;
    readonly rootfs: RootfsManager;
    readonly config: LinuxUserlandShellConfig;
  }) {
    this.subprocess = deps.subprocess;
    this.sandbox = deps.sandbox;
    this.sandboxPolicy = deps.sandboxPolicy;
    this.rootfs = deps.rootfs;
    this.config = {
      ...(deps.config.cwd === undefined ? {} : { cwd: deps.config.cwd }),
      timeoutMs: deps.config.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      maxTimeoutMs: deps.config.maxTimeoutMs ?? DEFAULT_MAX_TIMEOUT_MS,
      maxOutputBytes: deps.config.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
      maxSpillBytes: deps.config.maxSpillBytes ?? DEFAULT_MAX_SPILL_BYTES,
      graceMs: deps.config.graceMs ?? DEFAULT_GRACE_MS,
      dshHome: deps.config.dshHome,
    };
  }

  get sandboxMode(): SandboxMode {
    return this.sandboxPolicy.defaultMode;
  }

  resolve(request: ShellExecRequest): ShellExecSpec {
    const requestedTimeout = request.timeoutMs ?? this.config.timeoutMs;
    const timeoutMs = Math.max(1, Math.min(requestedTimeout, this.config.maxTimeoutMs));
    const stdoutMaxBytes = request.stdoutMaxBytes ?? this.config.maxOutputBytes;
    return {
      command: request.command,
      workdir: request.workdir ?? this.config.cwd ?? process.cwd(),
      timeoutMs,
      onExpiry: request.onExpiry ?? 'kill',
      stdoutMaxBytes,
      ...(request.signal === undefined ? {} : { signal: request.signal }),
      ...(request.stdin === undefined ? {} : { stdin: request.stdin }),
      ...(request.env === undefined ? {} : { env: request.env }),
      ...(request.dshEnv === undefined ? {} : { dshEnv: request.dshEnv }),
      sandboxPolicy: request.sandboxPolicy ?? this.sandboxPolicy.resolve(),
    };
  }

  async execute(spec: ShellExecSpec): Promise<ShellExecution> {
    const policy = spec.sandboxPolicy ?? this.sandboxPolicy.resolve();
    const useGuest = this.rootfs.isGuestActive();

    // Deadline wiring
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    const onParentAbort = (): void => controller.abort(spec.signal?.reason);
    if (spec.signal !== undefined) {
      if (spec.signal.aborted) {
        controller.abort(spec.signal.reason);
      } else {
        spec.signal.addEventListener('abort', onParentAbort, { once: true });
      }
    }
    if (spec.onExpiry === 'kill') {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort(new Error('BASH_TIMEOUT'));
      }, spec.timeoutMs);
    }
    const disarm = (): void => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      spec.signal?.removeEventListener('abort', onParentAbort);
    };

    let argv: readonly string[];
    let spawnCwd: string;
    let spawnEnv: NodeJS.ProcessEnv;
    let sandboxInfo: ShellSandboxInfo;

    try {
      if (useGuest) {
        const launcherPath = this.rootfs.launcherPath();
        if (launcherPath === undefined) {
          throw new LinuxUserlandError('LAUNCHER_UNAVAILABLE', 'libdsh_tawcroot.so not found in nativeLibraryDir');
        }
        if (process.platform !== 'win32') {
          ensureDevView(this.rootfs.devViewDir);
        }
        const workspaceRoot = policy.workspaceRoot ?? spec.workdir;
        const plan = buildTawcrootPlan({
          launcherPath,
          rootfsDir: this.rootfs.currentDir,
          devViewDir: this.rootfs.devViewDir,
          workspaceRoot,
          workdir: spec.workdir,
          dshHome: this.config.dshHome,
          command: spec.command,
          ...(spec.env === undefined ? {} : { env: spec.env }),
          ...(spec.dshEnv === undefined ? {} : { dshEnv: spec.dshEnv }),
        });
        argv = plan.argv;
        spawnCwd = plan.hostCwd;
        spawnEnv = plan.hostEnv;
        sandboxInfo = {
          mode: policy.mode,
          denied: false,
          enforcement: 'full',
        };
      } else {
        // Transparent fallback to Task 07 lightweight static bash mode.
        spawnCwd = spec.workdir;
        spawnEnv = { ...LIGHTWEIGHT_ENV_OVERRIDES, ...spec.env, ...spec.dshEnv };
        if (policy.mode === 'danger-full-access') {
          argv = ['bash', '-c', spec.command];
          sandboxInfo = { mode: policy.mode, denied: false };
        } else {
          const confined = await this.sandbox.confine(['bash', '-c', spec.command], policy, controller.signal);
          argv = confined.argv;
          sandboxInfo = {
            mode: policy.mode,
            denied: false,
            enforcement: confined.enforcement,
          };
        }
      }
    } catch (error) {
      disarm();
      throw error;
    }

    const collect = (maxBytes: number) => ({
      maxBytes,
      spill: { maxBytes: this.config.maxSpillBytes },
    });

    const handle = this.subprocess.spawn({
      argv,
      cwd: spawnCwd,
      stdio: {
        stdin: spec.stdin !== undefined ? { data: spec.stdin } : 'ignore',
        stdout: collect(spec.stdoutMaxBytes),
        stderr: collect(this.config.maxOutputBytes),
      },
      graceMs: this.config.graceMs,
      signal: controller.signal,
      env: spawnEnv,
    });

    const emptyReader: SubprocessOutputReader = {
      readFrom: () => ({ text: '', nextOffset: 0, lossy: false }),
    };
    const stdoutReader = handle.collected.stdout ?? emptyReader;
    const stderrReader = handle.collected.stderr ?? emptyReader;

    let status: 'running' | 'exited' | 'killed' = 'running';
    let exitCode: number | null = null;
    let termSignal: NodeJS.Signals | null = null;
    let stdoutOffset = 0;
    let stderrOffset = 0;
    let spawnError: unknown;
    let hasSpawnError = false;

    const done = handle.done
      .then((outcome) => {
        exitCode = outcome.exitCode;
        termSignal = outcome.signal;
        status = outcome.signal !== null ? 'killed' : 'exited';
      })
      .catch((error: unknown) => {
        spawnError = error;
        hasSpawnError = true;
        status = 'killed';
      })
      .finally(() => {
        disarm();
      });

    const proc: ShellProcess = {
      get status() {
        return status;
      },
      get exitCode() {
        return exitCode;
      },
      get signal() {
        return termSignal;
      },
      done,
      sandbox: sandboxInfo,
      readOutput(): ShellProcessRead {
        const out = stdoutReader.readFrom(stdoutOffset);
        stdoutOffset = out.nextOffset;
        const err = stderrReader.readFrom(stderrOffset);
        stderrOffset = err.nextOffset;
        const combined = out.text + err.text;
        const spillPath = out.spillPath ?? err.spillPath;
        return {
          text: combined,
          truncated: out.lossy || err.lossy,
          ...(spillPath === undefined ? {} : { spillPath }),
        };
      },
      kill(): void {
        handle.terminate();
      },
    };

    const resultPromise = done.then<ShellRunResult>(() => {
      if (hasSpawnError) {
        throw spawnError;
      }
      return {
        exitCode,
        signal: termSignal,
        timedOut,
        aborted: !timedOut && spec.signal?.aborted === true,
        timeoutMs: spec.timeoutMs,
        stdout: finalOutput(stdoutReader),
        stderr: finalOutput(stderrReader),
        sandbox: sandboxInfo,
      };
    });

    return {
      process: proc,
      result: () => resultPromise,
    };
  }
}
