/**
 * Entry point of the packaged DSH host process.
 *
 * The Android app never talks to Node over HTTP to find out what happened: it
 * listens on a private AF_UNIX socket and this script reports lifecycle state
 * there as JSON lines, using the frames defined in
 * `packages/android-protocol/src/host-auth.ts` (`starting`, `ready`, `fatal`,
 * `shutdown`, `shutdown-complete`). That keeps the handshake identical to the
 * one task 05 will extend with the real credential exchange.
 *
 * Startup sequence:
 *
 * 1. connect to the socket and send `starting`;
 * 2. boot the upstream CLI in-process through its public entry point
 *    (`@deepseek-ai/dsh/lib/bin.js` → `runCli()`), which keeps the whole
 *    published tree unmodified — no fork, no copy of its argument parsing;
 * 3. wait for the web bundle's readiness line, publish the port as `ready`;
 * 4. keep running until the shell sends `shutdown`.
 *
 * The upstream readiness line carries the one-shot sign-in URL (`?token=…`).
 * That token must not reach the log ring, and the protocol frame has no field
 * for it, so it is handed to the shell through a private 0600 file next to the
 * socket (`login.url`, written with a temp file + rename so it is never seen
 * half-written). Task 05 replaces this channel with the `auth-credential` frame
 * and loopback cookie injection.
 *
 * Usage (all paths resolved by `DshProcess`):
 *
 * ```
 * node --expose-internals --max-old-space-size=320 \
 *   --import <runtime>/android/preload.mjs \
 *   <runtime>/android/host-bootstrap.mjs \
 *   --socket <abstract-name> --socket-kind abstract --login-file <filesDir>/runtime-env/ipc/login.url \\
 *   --profile web --host 127.0.0.1 --port 0
 * ```
 */

import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Wire protocol version from `packages/android-protocol/src/errors.ts`. */
const PROTOCOL_VERSION = 1

/** Default budget for reaching the readiness line before the boot counts as failed. */
const DEFAULT_DEADLINE_MS = 240_000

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
const profile = options.get('profile') ?? 'web'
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

/**
 * The address Node connects to.
 *
 * Android's `LocalServerSocket` only binds abstract-namespace names (the
 * platform API has no `LocalSocketAddress` constructor), so `DshProcess` passes
 * `--socket-kind abstract` and the first NUL byte turns the same string into an
 * abstract address.
 */
const socketAddress = socketKind === 'abstract' ? `\u0000${socketPath}` : socketPath

/** File that carries the one-shot sign-in URL to the shell (task 04 bridge). */
const loginFile = options.get('login-file') ?? join(dirname(socketPath), 'login.url')

const startedAt = new Date()
let readySent = false
let shuttingDown = false
let client = null
/** Text kept for readiness detection so a split write still matches. */
let detectionBuffer = ''

/**
 * Send one protocol frame.
 * @param frame - JSON-serialisable frame with a `type` discriminator.
 */
function send(frame) {
  if (client === null || client.destroyed) return
  client.write(`${JSON.stringify(frame)}\n`)
}

/**
 * Report a terminal failure, then exit non-zero so the shell's restart guard
 * sees a crash rather than a silent hang.
 * @param code - fatal code from the protocol's `FATAL_CODES`.
 * @param message - sanitised, single-line explanation.
 */
function fatal(code, message) {
  send({ type: 'fatal', code, message: message.replaceAll(/\s+/g, ' ').slice(0, 2000), exitCode: 1 })
  process.exitCode = 1
  // Give the socket a turn of the loop to flush the frame before dying.
  setTimeout(() => process.exit(1), 25)
}

/** Hide the one-shot token: it must never reach the log ring. */
function redact(text) {
  return text.replaceAll(/(token=)[A-Za-z0-9._~+/=-]+/g, '$1<redacted>')
}

/**
 * Hand the one-shot sign-in URL to the shell.
 *
 * Written with a temporary file and a rename so a reader never observes a
 * partial URL, and with mode 0600 because the URL is a credential.
 * @param url - the readiness URL including its token.
 */
function publishLoginUrl(url) {
  const temporary = `${loginFile}.tmp`
  writeFileSync(temporary, `${url}\n`, { mode: 0o600 })
  renameSync(temporary, loginFile)
}

/** Forward child output to the shell's log stream, minus the token. */
function installStdoutRedaction() {
  const write = process.stdout.write.bind(process.stdout)
  process.stdout.write = function interceptedWrite(chunk, encoding, callback) {
    const text = typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk)
    if (!readySent) noteReadiness(text)
    return write(redact(text), encoding, callback)
  }
}

/**
 * Watch the boot output for the web bundle's readiness line.
 * @param text - a freshly written chunk.
 */
function noteReadiness(text) {
  detectionBuffer = `${detectionBuffer}${text}`.slice(-8192)
  const match = /dsh web:\s*(https?:\/\/\S+)/.exec(detectionBuffer)
  if (match === null) return
  let url
  try {
    url = new URL(match[1])
  } catch {
    return
  }
  readySent = true
  clearTimeout(deadline)
  try {
    publishLoginUrl(match[1])
  } catch (error) {
    fatal('READY_UNPUBLISHED', `cannot write ${loginFile}: ${error instanceof Error ? error.message : String(error)}`)
    return
  }
  send({
    type: 'ready',
    host: url.hostname,
    port: Number(url.port),
    profile,
    pid: process.pid,
    capabilities: ['web-ui'],
  })
}

/** The upstream CLI must believe it was started as `dsh --profile <name> …`. */
function installCliArguments() {
  process.argv = [
    process.execPath,
    fileURLToPath(new URL('./host-bootstrap.mjs', import.meta.url)),
    '--profile',
    profile,
    '--no-open',
    '--host',
    host,
    '--port',
    port,
  ]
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

const deadline = setTimeout(() => {
  fatal('READY_TIMEOUT', `the host did not report readiness within ${deadlineMs} ms`)
}, deadlineMs)
deadline.unref?.()

/** Boot the upstream CLI and translate its lifecycle into protocol frames. */
async function boot() {
  installCliArguments()
  const version = runtimeVersion()
  send({
    type: 'starting',
    protocolVersion: PROTOCOL_VERSION,
    pid: process.pid,
    startedAt: startedAt.toISOString(),
    ...(version === undefined ? {} : { runtimeVersion: version }),
  })
  try {
    const { runCli } = await import('@deepseek-ai/dsh/lib/bin.js')
    await runCli()
    // `runCli` resolves as soon as the profile is serving; the listening socket keeps
    // the event loop alive, so the only correct move is to stay out of the way until the
    // shell asks for shutdown. Exiting here tore the server down ~100 ms after it became
    // reachable (device: WebView got `net::ERR_CONNECTION_RESET`).
    if (readySent) await new Promise(() => {})
    if (!shuttingDown) {
      send({ type: 'fatal', code: 'BOOT_FAILED', message: 'the host exited during startup', exitCode: 0 })
      process.exit(0)
    }
  } catch (error) {
    fatal('BOOT_FAILED', error instanceof Error ? `${error.name}: ${error.message}` : String(error))
  }
}

/** Stop on order: answer the frame, then let the process die on its own terms. */
function handleShutdown(frame) {
  shuttingDown = true
  clearTimeout(deadline)
  const graceMs = Number.isFinite(frame.graceMs) ? Math.max(0, Math.min(Number(frame.graceMs), 4000)) : 3000
  send({
    type: 'shutdown-complete',
    exitCode: 0,
    clean: true,
    uptimeMs: Date.now() - startedAt.getTime(),
  })
  const terminate = () => {
    try {
      process.kill(process.pid, 'SIGTERM')
    } catch {
      // Already gone.
    }
  }
  // Let the frame leave the socket buffer first, then ask the runtime to stop
  // taking work; the hard exit is the backstop for a stuck shutdown.
  setTimeout(terminate, Math.min(50, graceMs))
  setTimeout(() => process.exit(0), graceMs)
}

/** Wire the socket: connect, stream frames in, and detect the shell vanishing. */
function connect(resolveBoot) {
  const attempt = (remaining) => {
    const socket = net.createConnection({ path: socketAddress })
    let buffer = ''
    socket.setNoDelay?.(true)
    socket.on('connect', () => {
      client = socket
      resolveBoot()
    })
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8')
      let index = buffer.indexOf('\n')
      while (index >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        index = buffer.indexOf('\n')
        if (line === '') continue
        let frame
        try {
          frame = JSON.parse(line)
        } catch {
          continue
        }
        if (frame?.type === 'shutdown') handleShutdown(frame)
      }
    })
    socket.on('error', (error) => {
      if (shuttingDown) return
      if (remaining > 0) {
        setTimeout(() => attempt(remaining - 1), 100)
        return
      }
      fatal('IPC_UNAVAILABLE', `cannot use the shell socket: ${error.message}`)
    })
    socket.on('close', () => {
      if (shuttingDown) return
      // The foreground service is the owner of this process: if the socket is
      // gone the shell is gone too, and an orphaned runtime would keep the
      // WebView running against a port nobody authenticated.
      process.exit(1)
    })
  }
  attempt(50)
}

installStdoutRedaction()
process.on('uncaughtException', (error) => {
  fatal('INTERNAL', error instanceof Error ? `${error.name}: ${error.message}` : String(error))
})
process.on('unhandledRejection', (reason) => {
  fatal('INTERNAL', reason instanceof Error ? `${reason.name}: ${reason.message}` : String(reason))
})
process.on('SIGTERM', () => process.exit(0))
process.on('SIGINT', () => process.exit(0))

await new Promise((resolve) => connect(resolve))
await boot()
