/**
 * Entry point of the packaged DSH host process (Task 05 loopback auth handshake).
 *
 * The Android shell creates a private UID-restricted Unix domain socket
 * (`0700` directory + `0600` socket file) and spawns this script:
 *
 * 1. Connect to the private socket and attach the single-use credential receiver
 *    BEFORE publishing `starting`.
 * 2. Emit `starting` (`protocolVersion: 1`, `pid`, `startedAt`, `runtimeVersion`).
 * 3. Receive exactly one `auth-credential` frame containing the shell's 256-bit
 *    CSPRNG credential (never passed via argv, env, URL, or disk file).
 *    Malformed credentials, duplicate credentials, or parent disconnect abort
 *    activation and exit non-zero.
 * 4. Boot the upstream `@deepseek-ai/dsh` Android profile via `runProfile` with
 *    the `android-auth.patch.yml` overlay (disabling `authentication-token`),
 *    strictly bound to `127.0.0.1` + OS-assigned port (`0`). The bundled pnpm
 *    is handed to the profile as a `packageManager` fact (command = the
 *    packaged Node binary, args = the packaged `pnpm.mjs`), so Plugin Manager
 *    never needs a system pnpm; its store and cache stay under `$DSH_HOME`.
 * 5. Mount `@dsh-instant/dsh-android-auth` on `ctx` to create the owner Peer
 *    and register the constant-time `dsh-android-session` Cookie verifier plus
 *    `/plugins` route authentication guard.
 * 6. Self-check the registered provider and emit `ready({ host: '127.0.0.1', port })`.
 * 7. Stay alive until `shutdown` arrives or the parent socket disconnects.
 */

import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import net from 'node:net'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import * as AndroidAuth from './dsh-android-auth/index.js'
import {
  ANDROID_SESSION_COOKIE_NAME,
  AndroidAuthHandshakeEnd,
  createSocketFrameChannel,
  HOST_AUTH_PROTOCOL_VERSION,
  receiveAndroidCredential,
} from './dsh-android-auth/index.js'

/** Default budget for reaching readiness before the boot counts as failed. */
const DEFAULT_DEADLINE_MS = 240_000

/** Budget for the shell to answer `starting` with `auth-credential`. */
const CREDENTIAL_HANDSHAKE_TIMEOUT_MS = 30_000

/** Read `--name value` pairs the shell passes on the command line. */
function parseArguments(argv) {
  const values = new Map()
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    if (!argument.startsWith('--')) continue
    const name = argument.slice(2)
    const next = argv[index + 1]
    if (next !== undefined && !next.startsWith('--')) {
      values.set(name, next)
      index += 1
    } else {
      values.set(name, '')
    }
  }
  return values
}

const options = parseArguments(process.argv.slice(2))
const socketPath = options.get('socket') ?? ''
const socketKind = options.get('socket-kind') ?? 'filesystem'
const profile = options.get('profile') ?? 'android'
const host = options.get('host') ?? '127.0.0.1'
const port = options.get('port') ?? '0'
const deadlineMs = Number(options.get('deadline-ms') ?? DEFAULT_DEADLINE_MS)

if (socketPath === '') {
  process.stderr.write('dsh-host-bootstrap: --socket is required\n')
  process.exit(2)
}

if (socketKind !== 'abstract' && socketKind !== 'filesystem') {
  process.stderr.write(`dsh-host-bootstrap: unknown --socket-kind ${socketKind}\n`)
  process.exit(2)
}

// Task 05 §3: never allow wildcard or non-loopback binds on the local Android host.
if (host !== '127.0.0.1') {
  process.stderr.write('dsh-host-bootstrap: --host must be 127.0.0.1\n')
  process.exit(2)
}

const socketAddress = socketKind === 'abstract' ? `\u0000${socketPath}` : socketPath
const androidAuthPatchPath = fileURLToPath(new URL('./android-auth.patch.yml', import.meta.url))

const startedAt = new Date()
let shuttingDown = false
let client = null
let activeCredential = null
let activeShutdown = null

/** Scrub any accidental secret appearance from stdout/stderr as defense-in-depth. */
function redact(text) {
  let out = text.replaceAll(/(token=)[A-Za-z0-9._~+/=-]+/g, '$1<redacted>')
  out = out.replaceAll(/(dsh-android-session=)[A-Za-z0-9._~+/=-]+/g, '$1<redacted>')
  if (activeCredential !== null && out.includes(activeCredential)) {
    out = out.replaceAll(activeCredential, '<redacted>')
  }
  return out
}

function installStreamRedaction() {
  const wrap = (stream) => {
    const original = stream.write.bind(stream)
    stream.write = function redactedWrite(chunk, encoding, callback) {
      const text = typeof chunk === 'string'
        ? chunk
        : Buffer.isBuffer(chunk)
          ? chunk.toString('utf8')
          : String(chunk)
      return original(redact(text), encoding, callback)
    }
  }
  wrap(process.stdout)
  wrap(process.stderr)
}

/** Send one JSON-lines protocol frame over the private IPC socket. */
function send(frame) {
  if (client === null || client.destroyed) return
  client.write(`${JSON.stringify({ protocolVersion: HOST_AUTH_PROTOCOL_VERSION, ...frame })}\n`)
}

/** Report a terminal failure and exit non-zero. */
function fatal(code, message) {
  if (shuttingDown) return
  shuttingDown = true
  clearTimeout(deadline)
  const sanitized = redact(message).replaceAll(/\s+/g, ' ').slice(0, 500)
  send({ type: 'fatal', code, message: sanitized, exitCode: 1 })
  process.exitCode = 1
  setTimeout(() => process.exit(1), 30)
}

/** Version of the packaged runtime, read from the tree this file lives in. */
function runtimeVersion() {
  try {
    const packageFile = fileURLToPath(new URL('../node_modules/@deepseek-ai/dsh/package.json', import.meta.url))
    return JSON.parse(readFileSync(packageFile, 'utf8')).version
  } catch {
    return undefined
  }
}

/**
 * The profile's `packageManager` fact (upstream `ProfilePnpmInvocation`):
 * `command` is run with these `args` before Plugin Manager's own arguments, and
 * `env` applies only to those subprocesses. Handing it to `runProfile` makes
 * the packaged pnpm authoritative — Plugin Manager's `pnpmCommand` config and
 * the system PATH are never consulted.
 *
 * `command` is the packaged Node binary (`DSH_NODE_BIN` is exported by the
 * Kotlin host; `process.execPath` is the same binary when the host was spawned
 * through the runtime's `env/bin/node` link). The store and cache live under
 * `$DSH_HOME` so nothing is written outside the app's private storage, and
 * `package_import_method=copy` replaces pnpm's hardlink/clone default: the
 * runtime tree can be on a different mount than the profile, and hardlinks
 * across mounts fail or leave the runtime mutable through the store.
 * @returns the invocation, or undefined when the packaged pnpm is missing.
 */
function bundledPackageManager() {
  const pnpmScript = fileURLToPath(new URL('../pnpm.mjs', import.meta.url))
  if (!existsSync(pnpmScript)) {
    process.stderr.write(`dsh-host-bootstrap: packaged pnpm is missing at ${pnpmScript}\n`)
    return undefined
  }
  const command = process.env.DSH_NODE_BIN ?? process.execPath
  const home = process.env.DSH_HOME ?? ''
  const env = {
    npm_config_package_import_method: 'copy',
    pnpm_config_package_import_method: 'copy',
    npm_config_update_notifier: 'false',
    pnpm_config_update_notifier: 'false',
    npm_config_fund: 'false',
    pnpm_config_fund: 'false',
    npm_config_audit: 'false',
    pnpm_config_audit: 'false',
  }
  if (home !== '') {
    const storeDir = join(home, 'pnpm-store')
    const cacheDir = join(home, 'pnpm-cache')
    const stateDir = join(home, 'pnpm-state')
    for (const dir of [storeDir, cacheDir, stateDir]) mkdirSync(dir, { recursive: true })
    Object.assign(env, {
      npm_config_store_dir: storeDir,
      pnpm_config_store_dir: storeDir,
      npm_config_cache_dir: cacheDir,
      pnpm_config_cache_dir: cacheDir,
      npm_config_cache: cacheDir,
      npm_config_state_dir: stateDir,
      pnpm_config_state_dir: stateDir,
      XDG_CACHE_HOME: join(home, 'cache'),
      XDG_DATA_HOME: join(home, 'data'),
      XDG_STATE_HOME: join(home, 'state'),
      TMPDIR: process.env.TMPDIR ?? join(home, 'tmp'),
    })
  }
  return { command, args: [pnpmScript], env }
}

/**
 * Create the shared agent workspace and make it the host's working directory.
 *
 * Upstream sandbox policy takes its workspace boundary from the session cwd, and
 * `runProfile` seeds `profileContext.cwd` from `process.cwd()`; without this the
 * host would inherit the runtime install directory (read-only app storage) and
 * every confined tool call would target the wrong tree. On Android `DSH_HOME` is
 * `<filesDir>/dsh-home`, so the workspace is `<filesDir>/workspaces/default`,
 * matching the launcher's own layout. Profile and patch paths stay absolute, so
 * changing the cwd cannot move the profile.
 * @returns the absolute workspace path now in effect.
 */
function enterAgentWorkspace() {
  const home = process.env.DSH_HOME ?? ''
  const workspace = home === ''
    ? resolve(homedir(), 'workspaces', 'default')
    : resolve(home, '..', 'workspaces', 'default')
  mkdirSync(workspace, { recursive: true })
  process.chdir(workspace)
  return workspace
}

const deadline = setTimeout(() => {
  fatal('AUTH_FAILED', `the host did not report readiness within ${deadlineMs} ms`)
}, deadlineMs)
deadline.unref?.()

/** Gracefully tear down the booted Cordis tree and reply `shutdown-complete`. */
async function performShutdown(exitCode, replyFrame) {
  if (shuttingDown) return
  shuttingDown = true
  clearTimeout(deadline)
  try {
    if (activeShutdown !== null) {
      await activeShutdown.shutdown(exitCode)
    }
  } catch {
    // Best-effort disposal; process exits below.
  }
  if (replyFrame) {
    send({
      type: 'shutdown-complete',
      exitCode,
      clean: exitCode === 0,
      uptimeMs: Date.now() - startedAt.getTime(),
    })
  }
  setTimeout(() => process.exit(exitCode), 30)
}

/** Connect to the private Unix domain socket owned by the shell. */
function connectSocket() {
  return new Promise((resolve, reject) => {
    const attempt = (remaining) => {
      const socket = net.createConnection({ path: socketAddress })
      let opened = false
      socket.setNoDelay?.(true)
      socket.once('connect', () => {
        opened = true
        client = socket
        resolve(socket)
      })
      socket.once('error', (error) => {
        if (opened) return
        socket.destroy()
        if (remaining > 0) {
          setTimeout(() => attempt(remaining - 1), 100)
          return
        }
        reject(error)
      })
    }
    attempt(50)
  })
}

async function boot() {
  let socket
  try {
    socket = await connectSocket()
  } catch (error) {
    process.stderr.write(`dsh-host-bootstrap: cannot connect to private IPC socket: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(1)
  }

  const channel = createSocketFrameChannel(socket)
  const receipt = receiveAndroidCredential(channel, { timeoutMs: CREDENTIAL_HANDSHAKE_TIMEOUT_MS })

  // Listen for `shutdown` frames on the same private channel after credential delivery too.
  channel.on('message', (frame) => {
    if (typeof frame === 'object' && frame !== null && frame.type === 'shutdown') {
      void performShutdown(0, true)
    }
  })

  // Emit `starting` ONLY after the credential receiver is already attached.
  const version = runtimeVersion()
  send({
    type: 'starting',
    pid: process.pid,
    startedAt: startedAt.toISOString(),
    ...(version === undefined ? {} : { runtimeVersion: version }),
  })

  let credential
  try {
    credential = await receipt.credential
    receipt.signal.throwIfAborted()
  } catch (error) {
    if (error instanceof AndroidAuthHandshakeEnd) {
      if (error.kind === 'shutdown') {
        await performShutdown(0, true)
        return
      }
      if (error.kind === 'timeout') {
        fatal('AUTH_FAILED', 'timed out waiting for auth-credential from shell')
        return
      }
      // Parent IPC disconnected before credential delivery -> exit non-zero cleanly.
      process.exit(1)
    }
    fatal('AUTH_FAILED', error instanceof Error ? error.message : 'invalid auth-credential handshake')
    return
  }

  activeCredential = credential

  // Any subsequent protocol violation (duplicate credential) or parent disconnect tears down the host.
  const onChannelEnd = () => {
    const reason = receipt.signal.reason
    if (reason instanceof AndroidAuthHandshakeEnd && reason.kind === 'shutdown') {
      void performShutdown(0, true)
      return
    }
    if (reason instanceof AndroidAuthHandshakeEnd && reason.kind === 'disconnected') {
      void performShutdown(1, false)
      return
    }
    fatal('AUTH_FAILED', reason instanceof Error ? reason.message : 'authentication channel aborted')
  }
  receipt.signal.addEventListener('abort', onChannelEnd, { once: true })
  if (receipt.signal.aborted) {
    onChannelEnd()
    return
  }

  // Boot the unmodified upstream profile via `@deepseek-ai/dsh/profile-boot`.
  const [{ loadLayeredEnv }, { runProfile }] = await Promise.all([
    import('@deepseek-ai/dsh-app-boot'),
    import('@deepseek-ai/dsh/profile-boot'),
  ])

  // The session workspace is the cwd the profile boots in; pinned before the
  // profile reads `process.cwd()` for `profileContext.cwd`.
  enterAgentWorkspace()

  const running = await runProfile({
    environment: loadLayeredEnv('dsh'),
    profile,
    patchFiles: [androidAuthPatchPath],
    args: ['--no-open', '--host', host, '--port', port],
    packageManager: bundledPackageManager(),
  })
  activeShutdown = running.shutdown

  const canPublish = () => !shuttingDown && channel.connected && !receipt.signal.aborted
  if (!canPublish()) {
    await performShutdown(1, false)
    return
  }

  const { ctx } = running
  ctx.effect(() => () => {
    receipt.signal.removeEventListener('abort', onChannelEnd)
    receipt.dispose()
    channel.close()
    activeCredential = null
  }, 'android-host: auth channel')

  // Mount the Cordis Android authentication provider with the single-use credential.
  await ctx.plugin(AndroidAuth, { readSecret: () => credential }).await()
  if (!canPublish()) {
    await performShutdown(1, false)
    return
  }

  // Verify self-admission before announcing readiness.
  const admission = ctx.connection.authentication.authenticate({
    headers: { cookie: `${ANDROID_SESSION_COOKIE_NAME}=${credential}` },
  })
  if ('rejection' in admission) {
    fatal('AUTH_FAILED', 'dsh-android-auth provider did not accept its startup credential')
    return
  }

  const boundHost = ctx.webServer?.host
  const boundPort = ctx.webServer?.port
  if (boundHost !== '127.0.0.1' || typeof boundPort !== 'number' || boundPort < 1024 || boundPort > 65535) {
    fatal('PORT_BIND_FAILED', `unexpected listener address ${String(boundHost)}:${String(boundPort)}`)
    return
  }

  clearTimeout(deadline)
  send({
    type: 'ready',
    host: '127.0.0.1',
    port: boundPort,
    profile,
    pid: process.pid,
    capabilities: ['web-ui'],
  })

  // Keep alive while the webserver and IPC socket own the process lifetime.
  await new Promise(() => {})
}

installStreamRedaction()
process.on('uncaughtException', (error) => {
  fatal('UNKNOWN', error instanceof Error ? `${error.name}: ${error.message}` : String(error))
})
process.on('unhandledRejection', (reason) => {
  fatal('UNKNOWN', reason instanceof Error ? `${reason.name}: ${reason.message}` : String(reason))
})

await boot()
