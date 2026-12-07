#!/usr/bin/env node
/**
 * Build and verify the runtime asset that Android installs into
 * `filesDir/runtime/current/`.
 *
 * The asset is a zip archive, not a tarball, because the installer extracts it
 * with `java.util.zip.ZipFile` on the device: that needs no `tar`/`unzip`
 * binary, it validates each entry's CRC while streaming, and it keeps
 * `RuntimeInstaller` unit-testable on a plain JVM. The packer therefore also
 * owns the archive's contract — deterministic entry order and timestamps, one
 * `runtime-manifest.json` inside the archive, and a sidecar JSON that pins the
 * archive digest for CI.
 *
 * Layout inside the archive:
 *
 * ```
 * package.json                  pin of the production dependency tree
 * package-lock.json             resolved tree (reproducibility evidence)
 * node_modules/                 @deepseek-ai/dsh production dependencies only
 * pnpm.mjs                      standalone pnpm bundle (upstream `dist/pnpm.mjs`)
 * worker.js                     the bundle's worker side
 * pnpmrc                        the bundle's built-in npmrc
 * android/host-bootstrap.mjs    IPC + profile boot entry (preload applies too)
 * android/preload.mjs           `--import` hook for the two pending upstream PRs
 * runtime-manifest.json         versions, tree digest and key-file checksums
 * ```
 *
 * Usage:
 *
 * ```
 * node runtime-builder/pack-dsh.mjs --abi arm64-v8a             # build + verify
 * node runtime-builder/pack-dsh.mjs --abi arm64-v8a --verify    # build if absent, then verify
 * node runtime-builder/pack-dsh.mjs --abi arm64-v8a --verify --skip-build
 * ```
 *
 * Exit code 0 means the archive on disk is complete, matches its manifest and
 * its sidecar, and contains nothing the prune rules were supposed to remove.
 * Any other outcome is a non-zero exit with a single actionable error line.
 * @module runtime-builder/pack-dsh
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import zlib from 'node:zlib'

/** Repository root (the packer lives one directory below it). */
const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')

/** Fixed MS-DOS timestamp for every entry: 1980-01-01 00:00:00, the format's epoch. */
const ZIP_DOS_DATE = 0x0021
const ZIP_DOS_TIME = 0x0000

/** Path of the manifest inside the archive; excluded from its own tree digest. */
const MANIFEST_NAME = 'runtime-manifest.json'

/** Files whose SHA-256 the installer re-checks after extraction. */
const KEY_FILES = [
  'package.json',
  'package-lock.json',
  'pnpm.mjs',
  'worker.js',
  'android/host-bootstrap.mjs',
  'android/preload.mjs',
  'android/sharp-shim.mjs',
  'android/android-auth.patch.yml',
  'android/dsh-android-auth/index.js',
  'node_modules/@deepseek-ai/dsh/package.json',
  'node_modules/@deepseek-ai/dsh/lib/bin.js',
  'node_modules/@dsh-instant/dsh-android-app/package.json',
  'node_modules/@dsh-instant/dsh-android-app/cordis.patch.yml',
  'node_modules/@dsh-instant/dsh-android-client/package.json',
  'node_modules/@dsh-instant/dsh-android-client/cordis.patch.yml',
  'node_modules/@dsh-instant/dsh-android-auth/package.json',
]

/** CLI surface of the packer. */
const USAGE = `usage: node runtime-builder/pack-dsh.mjs [options]

  --abi <abi>          target ABI: arm64-v8a (default) or x86_64
  --verify             verify the existing archive (builds first when it is missing)
  --skip-build         fail instead of building when --verify finds no archive
  --rebuild            rebuild even when the existing archive matches the lock
  --registry <url>     npm registry for the dependency install
  --allow-scripts      run dependency install scripts (default: --ignore-scripts)
  --reuse-stage        skip the dependency install when the staged tree still exists
  --json               emit the verification report as JSON only
  --help               print this help`

/**
 * Print the usage block and exit.
 * @param code - process exit code.
 */
function usage(code) {
  const out = code === 0 ? process.stdout : process.stderr
  out.write(`${USAGE}\n`)
  process.exit(code)
}

/** Parse the packer's own arguments. */
function parseArgs(argv) {
  const options = {
    abi: 'arm64-v8a',
    verify: false,
    skipBuild: false,
    rebuild: false,
    registry: process.env.npm_config_registry ?? 'https://registry.npmjs.org/',
    allowScripts: false,
    reuseStage: false,
    json: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]
    switch (argument) {
      case '--abi':
        options.abi = argv[++index] ?? ''
        break
      case '--verify':
        options.verify = true
        break
      case '--skip-build':
        options.skipBuild = true
        break
      case '--rebuild':
        options.rebuild = true
        break
      case '--registry':
        options.registry = argv[++index] ?? ''
        break
      case '--allow-scripts':
        options.allowScripts = true
        break
      case '--reuse-stage':
        options.reuseStage = true
        break
      case '--json':
        options.json = true
        break
      case '--help':
      case '-h':
        usage(0)
        break
      default:
        fail(`unknown argument ${JSON.stringify(argument)}`)
    }
  }
  if (options.abi === '') fail('--abi needs a value (arm64-v8a or x86_64)')
  return options
}

/**
 * Print an actionable error and exit non-zero.
 * @param message - what went wrong, in one line.
 */
function fail(message) {
  process.stderr.write(`pack-dsh: ${message}\n`)
  process.exit(1)
}

/**
 * Read and parse a JSON file.
 * @param file - absolute path.
 */
function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

/**
 * Write pretty JSON with a trailing newline.
 * @param file - absolute path.
 * @param value - serialisable value.
 */
function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`)
}

/**
 * Format a byte count for the size report.
 * @param bytes - non-negative byte count.
 */
function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes} B`
  const units = ['KiB', 'MiB', 'GiB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit += 1
  }
  return `${value.toFixed(1)} ${units[unit]}`
}

/**
 * Run a child process and return its captured output.
 * @param command - executable name or path.
 * @param args - argument list.
 * @param options - `cwd`, and whether to stream output to the console.
 */
function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024,
    shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(command),
    stdio: options.stream ? 'inherit' : 'pipe',
  })
  if (result.error) fail(`cannot run ${command}: ${result.error.message}`)
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  }
}

/** Recursively list regular files below a directory, sorted by relative path. */
function listFiles(directory) {
  const files = []
  const walk = (current, prefix) => {
    const entries = fs.readdirSync(current, { withFileTypes: true })
    for (const entry of entries) {
      const absolute = path.join(current, entry.name)
      const relative = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      if (entry.isDirectory()) {
        walk(absolute, relative)
      } else if (entry.isFile()) {
        files.push(relative)
      } else if (entry.isSymbolicLink()) {
        // Dependencies may contain links; the archive stores regular files, so
        // dereference them (a dangling link is a hard error, not an omission).
        const target = fs.statSync(absolute, { throwIfNoEntry: false })
        if (target === undefined) fail(`dangling symlink in runtime tree: ${relative}`)
        if (target.isFile()) files.push(relative)
      }
    }
  }
  walk(directory, '')
  files.sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
  return files
}

/** Remove a directory tree when it exists. */
function removeTree(target) {
  fs.rmSync(target, { recursive: true, force: true })
}

/** Create a directory tree. */
function makeDir(target) {
  fs.mkdirSync(target, { recursive: true })
}

/** CRC-32 (IEEE 802.3) as required by the zip local/central headers. */
const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index += 1) {
    let value = index
    for (let bit = 0; bit < 8; bit += 1) value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    table[index] = value >>> 0
  }
  return table
})()

/**
 * Compute a buffer's CRC-32.
 * @param buffer - input bytes.
 */
function crc32(buffer) {
  let crc = 0xffffffff
  for (let index = 0; index < buffer.length; index += 1) {
    crc = CRC_TABLE[(crc ^ buffer[index]) & 0xff] ^ (crc >>> 8)
  }
  return (crc ^ 0xffffffff) >>> 0
}

/**
 * Write a deterministic zip archive.
 *
 * Entries are stored in the order given (the caller passes sorted paths), the
 * timestamp is fixed, and no extra fields are emitted, so two runs over the
 * same bytes produce the same archive digest.
 * @param outputFile - archive path to create.
 * @param entries - `{ name, data, method }` records, already sorted by name.
 */
function writeZip(outputFile, entries) {
  const fd = fs.openSync(outputFile, 'w')
  const central = []
  let offset = 0
  const write = (buffer) => {
    fs.writeSync(fd, buffer, 0, buffer.length)
    offset += buffer.length
  }
  try {
    for (const entry of entries) {
      const name = Buffer.from(entry.name, 'utf8')
      const data = entry.data
      const crc = crc32(data)
      // Never grow an entry: a stored record beats a larger deflate one.
      let method = 8
      let payload = zlib.deflateRawSync(data, { level: 9 })
      if (payload.length >= data.length) {
        method = 0
        payload = data
      }
      const localOffset = offset
      const header = Buffer.alloc(30)
      header.writeUInt32LE(0x04034b50, 0)
      header.writeUInt16LE(20, 4)
      header.writeUInt16LE(0x0800, 6)
      header.writeUInt16LE(method, 8)
      header.writeUInt16LE(ZIP_DOS_TIME, 10)
      header.writeUInt16LE(ZIP_DOS_DATE, 12)
      header.writeUInt32LE(crc, 14)
      header.writeUInt32LE(payload.length, 18)
      header.writeUInt32LE(data.length, 22)
      header.writeUInt16LE(name.length, 26)
      header.writeUInt16LE(0, 28)
      central.push({ name, crc, size: data.length, compressed: payload.length, offset: localOffset, method })
      write(header)
      write(name)
      write(payload)
    }
    const centralStart = offset
    for (const entry of central) {
      const header = Buffer.alloc(46)
      header.writeUInt32LE(0x02014b50, 0)
      header.writeUInt16LE(0x031e, 4) // made by: Unix, zip 3.0
      header.writeUInt16LE(20, 6)
      header.writeUInt16LE(0x0800, 8)
      header.writeUInt16LE(entry.method, 10)
      header.writeUInt16LE(ZIP_DOS_TIME, 12)
      header.writeUInt16LE(ZIP_DOS_DATE, 14)
      header.writeUInt32LE(entry.crc, 16)
      header.writeUInt32LE(entry.compressed, 20)
      header.writeUInt32LE(entry.size, 24)
      header.writeUInt16LE(entry.name.length, 28)
      header.writeUInt16LE(0, 30)
      header.writeUInt16LE(0, 32)
      header.writeUInt16LE(0, 34)
      header.writeUInt16LE(0, 36)
      header.writeUInt32LE(((0o100644 << 16) >>> 0), 38)
      header.writeUInt32LE(entry.offset, 42)
      write(header)
      write(entry.name)
    }
    const centralSize = offset - centralStart
    const end = Buffer.alloc(22)
    end.writeUInt32LE(0x06054b50, 0)
    end.writeUInt16LE(0, 4)
    end.writeUInt16LE(0, 6)
    end.writeUInt16LE(central.length, 8)
    end.writeUInt16LE(central.length, 10)
    end.writeUInt32LE(centralSize, 12)
    end.writeUInt32LE(centralStart, 16)
    end.writeUInt16LE(0, 20)
    write(end)
  } finally {
    fs.closeSync(fd)
  }
}

/**
 * Read every entry of a zip archive into memory, validating its CRC and size.
 * @param archive - archive bytes.
 * @returns entry name → `{ data, method, crc }`.
 */
function readZip(archive) {
  const minimumEocd = 22
  let eocd = -1
  for (let index = archive.length - minimumEocd; index >= Math.max(0, archive.length - 65557); index -= 1) {
    if (archive.readUInt32LE(index) === 0x06054b50) {
      eocd = index
      break
    }
  }
  if (eocd < 0) fail('archive has no end-of-central-directory record')
  const count = archive.readUInt16LE(eocd + 10)
  const centralSize = archive.readUInt32LE(eocd + 12)
  const centralOffset = archive.readUInt32LE(eocd + 16)
  if (centralOffset + centralSize > archive.length) fail('archive central directory runs past the end of the file')
  if (archive.readUInt32LE(centralOffset) !== 0x02014b50) fail('archive central directory does not start with a directory entry')

  const entries = new Map()
  let cursor = centralOffset
  for (let index = 0; index < count; index += 1) {
    if (archive.readUInt32LE(cursor) !== 0x02014b50) fail(`central directory entry ${index} has a bad signature`)
    const method = archive.readUInt16LE(cursor + 10)
    const crc = archive.readUInt32LE(cursor + 16)
    const compressedSize = archive.readUInt32LE(cursor + 20)
    const size = archive.readUInt32LE(cursor + 24)
    const nameLength = archive.readUInt16LE(cursor + 28)
    const extraLength = archive.readUInt16LE(cursor + 30)
    const commentLength = archive.readUInt16LE(cursor + 32)
    const localOffset = archive.readUInt32LE(cursor + 42)
    const name = archive.toString('utf8', cursor + 46, cursor + 46 + nameLength)
    cursor += 46 + nameLength + extraLength + commentLength

    if (archive.readUInt32LE(localOffset) !== 0x04034b50) fail(`local header for ${name} has a bad signature`)
    const localNameLength = archive.readUInt16LE(localOffset + 26)
    const localExtraLength = archive.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    const payload = archive.subarray(dataStart, dataStart + compressedSize)
    const data = method === 0 ? Buffer.from(payload) : zlib.inflateRawSync(payload)
    if (data.length !== size) fail(`entry ${name} inflates to ${data.length} bytes, expected ${size}`)
    if (crc32(data) !== crc) fail(`entry ${name} fails its CRC check`)
    entries.set(name, { data, method, crc })
  }
  return entries
}

/**
 * Compute the archive-wide tree digest over `size`, then `sha256`, for every
 * entry except the manifest that carries the digest.
 * @param files - iterable of `[name, { data }]`.
 */
function treeDigest(files) {
  const hash = createHash('sha256')
  const names = [...files].map(([name]) => name).sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
  const map = new Map(files)
  for (const name of names) {
    if (name === MANIFEST_NAME) continue
    const data = map.get(name).data
    hash.update(`${name}\u0000${data.length}\u0000${createHash('sha256').update(data).digest('hex')}\n`)
  }
  return hash.digest('hex')
}

/**
 * Hash a file on disk.
 * @param file - absolute path.
 */
function sha256File(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

/** Foreign-platform markers that identify a prebuild unusable on Android. */
const FOREIGN_MARKERS = [
  'darwin-arm64',
  'darwin-x64',
  'darwin-universal',
  'win32-arm64',
  'win32-ia32',
  'win32-x64',
  'linux-arm64',
  'linux-arm',
  'linux-ia32',
  'linux-x64',
  'linux-ppc64',
  'linux-s390x',
  'freebsd-x64',
  'openbsd-x64',
  'sunos-x64',
  'android-x64',
  'android-ia32',
]

/**
 * Decide whether a relative path is a prebuild for another platform.
 * @param relative - archive-relative path with forward slashes.
 * @param markers - the target's accepted platform markers from the lock file.
 */
function isForeignPrebuild(relative, markers) {
  const lower = relative.toLowerCase()
  if (!/(prebuilds?|@img|@reflink|build\/koffi|sharp-|\.node$)/.test(lower)) return false
  for (const marker of FOREIGN_MARKERS) {
    if (!lower.includes(marker)) continue
    // Keep the marker only when the target itself names it (for example a
    // hypothetical android-arm64 prebuild).
    if (markers.includes(marker)) continue
    return true
  }
  return false
}

/**
 * Apply the prune rules to the staged tree, returning per-rule byte savings.
 * @param stage - staged runtime root.
 * @param options - `{ lock, target }`.
 */
function prune(stage, options) {
  const { lock, target } = options
  const rules = lock.prune
  const savings = new Map()
  const record = (rule, bytes) => savings.set(rule, (savings.get(rule) ?? 0) + bytes)
  const files = listFiles(stage)
  for (const relative of files) {
    const absolute = path.join(stage, relative)
    const size = fs.statSync(absolute).size
    const segments = relative.split('/')
    const isDeepseek = relative.startsWith('node_modules/@deepseek-ai/')
    let reason
    if (/\.map$/.test(relative)) {
      reason = 'source maps'
    } else if (relative === 'node_modules/.bin' || relative.startsWith('node_modules/.bin/')) {
      reason = 'bin shims'
    } else if (isForeignPrebuild(relative, target.platformMarkers)) {
      reason = 'foreign prebuilds'
    } else if (segments.length > 2 && segments.slice(1, -1).some((seg) => rules.dropTestDirectories.includes(seg)) && relative.startsWith('node_modules/')) {
      reason = 'test directories'
    } else if (rules.dropTestFilePatterns.some((suffix) => relative.endsWith(suffix))) {
      reason = 'test files'
    } else if (!isDeepseek && segments.length > 2 && rules.dropDocDirectoriesOutsideDeepseek.includes(segments[segments.length - 2]) && relative.startsWith('node_modules/')) {
      reason = 'third-party docs'
    }
    if (reason === undefined) continue
    record(reason, size)
    fs.rmSync(absolute, { force: true })
  }
  return savings
}

/**
 * Pick the dsh dependency pin and the target mapping from the lock file.
 * @param options - parsed CLI options.
 */
function loadIdentity(options) {
  const lock = readJson(path.join(HERE, 'dsh', 'lock.json'))
  const target = lock.targets[options.abi]
  if (target === undefined) fail(`no target ${JSON.stringify(options.abi)} in runtime-builder/dsh/lock.json (known: ${Object.keys(lock.targets).join(', ')})`)
  return { lock, target }
}

/**
 * Fetch the pinned pnpm tarball into the cache, verifying its SHA-256.
 * @param lock - parsed lock file.
 */
async function fetchPnpm(lock) {
  const cache = path.join(HERE, '.cache')
  makeDir(cache)
  const tarball = path.join(cache, `pnpm-${lock.pnpm.version}.tgz`)
  if (fs.existsSync(tarball) && sha256File(tarball) === lock.pnpm.sha256) return tarball
  process.stdout.write(`fetching pnpm ${lock.pnpm.version} from ${lock.pnpm.tarball}\n`)
  const response = await fetch(lock.pnpm.tarball)
  if (!response.ok) fail(`cannot download pnpm: HTTP ${response.status} ${response.statusText}`)
  const bytes = Buffer.from(await response.arrayBuffer())
  const digest = createHash('sha256').update(bytes).digest('hex')
  if (digest !== lock.pnpm.sha256) fail(`pnpm tarball digest ${digest} does not match the lock ${lock.pnpm.sha256}`)
  fs.writeFileSync(tarball, bytes)
  return tarball
}

/**
 * Install the pnpm bundle the runtime exposes as `pnpm.mjs`.
 *
 * Upstream publishes `dist/pnpm.mjs` as one self-contained ES module next to
 * `worker.js`; task 03 proved this pair runs the plugin manager's installs on
 * Android. `dist/node_modules` only carries node-gyp and native reflink
 * helpers for `pnpm env`, which the phone never runs, so it stays out of the
 * archive.
 * @param tarball - verified pnpm tarball.
 * @param stage - staged runtime root.
 */
function stagePnpm(tarball, stage) {
  const unpack = path.join(HERE, '.work', 'pnpm-unpack')
  removeTree(unpack)
  makeDir(unpack)
  const extracted = run('tar', ['-xzf', tarball, '-C', unpack, '--strip-components=1'])
  if (extracted.status !== 0) fail(`cannot extract the pnpm tarball: ${extracted.stderr.trim() || `tar exited ${extracted.status}`}`)
  const dist = path.join(unpack, 'dist')
  if (!fs.existsSync(path.join(dist, 'pnpm.mjs'))) fail('pnpm tarball has no dist/pnpm.mjs')
  fs.copyFileSync(path.join(dist, 'pnpm.mjs'), path.join(stage, 'pnpm.mjs'))
  if (fs.existsSync(path.join(dist, 'worker.js'))) fs.copyFileSync(path.join(dist, 'worker.js'), path.join(stage, 'worker.js'))
  if (fs.existsSync(path.join(dist, 'pnpmrc'))) fs.copyFileSync(path.join(dist, 'pnpmrc'), path.join(stage, 'pnpmrc'))
}

/**
 * Install `@deepseek-ai/dsh`'s production dependency tree into the stage.
 * @param stage - staged runtime root.
 * @param options - parsed CLI options plus `{ lock, target }`.
 */
function installDependencies(stage, options) {
  const { lock, target } = options
  writeJson(path.join(stage, 'package.json'), {
    name: 'dsh-runtime',
    private: true,
    type: 'module',
    description: `Android-dsh-instant runtime dependencies for ${target.destOs}/${target.destCpu}, generated by runtime-builder/pack-dsh.mjs`,
    dependencies: { '@deepseek-ai/dsh': lock.dsh.version },
  })

  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
  const base = [
    'install',
    '--omit=dev',
    '--no-audit',
    '--no-fund',
    `--registry=${options.registry}`,
    `--os=${target.npmOs}`,
    `--cpu=${target.npmCpu}`,
  ]
  if (!options.allowScripts) base.push('--ignore-scripts')

  const started = Date.now()
  process.stdout.write(`installing @deepseek-ai/dsh@${lock.dsh.version} (os=${target.npmOs} cpu=${target.npmCpu})\n`)
  let result = run(npm, base, { cwd: stage })
  let enforced = true
  if (result.status !== 0) {
    const output = `${result.stdout}\n${result.stderr}`
    if (/EBADPLATFORM|not compatible with your operating system|Unsupported platform/i.test(output)) {
      process.stdout.write('a production dependency declares no Android build; retrying with --force\n')
      result = run(npm, [...base, '--force'], { cwd: stage })
      enforced = false
    }
    if (result.status !== 0) {
      const tail = `${result.stdout}\n${result.stderr}`.trim().split('\n').slice(-25).join('\n')
      fail(`npm install failed (exit ${result.status}):\n${tail}`)
    }
  }
  const elapsed = ((Date.now() - started) / 1000).toFixed(1)
  const installed = readJson(path.join(stage, 'node_modules/@deepseek-ai/dsh/package.json'))
  if (installed.version !== lock.dsh.version) fail(`installed @deepseek-ai/dsh ${installed.version}, expected ${lock.dsh.version}`)
  process.stdout.write(`installed in ${elapsed}s (platform pin ${enforced ? 'enforced' : 'relaxed with --force'})\n`)
  return { elapsedSeconds: Number(elapsed), platformEnforced: enforced, ignoreScripts: !options.allowScripts }
}

/**
 * Copy the Android-side runtime entry points into the stage.
 * @param stage - staged runtime root.
 */
function stageAndroidScripts(stage) {
  const source = path.join(HERE, 'android')
  const target = path.join(stage, 'android')
  makeDir(target)
  for (const name of fs.readdirSync(source)) {
    if (!name.endsWith('.mjs') && !name.endsWith('.yml')) continue
    fs.copyFileSync(path.join(source, name), path.join(target, name))
  }
  for (const required of ['host-bootstrap.mjs', 'preload.mjs', 'android-auth.patch.yml']) {
    if (!fs.existsSync(path.join(target, required))) fail(`runtime-builder/android/${required} is missing`)
  }
  // Stage the compiled `@dsh-instant/dsh-android-auth` Cordis plugin beside the bootstrap.
  const authPkgRoot = path.join(ROOT, 'packages', 'dsh-android-auth')
  const authDist = path.join(authPkgRoot, 'dist')
  const pnpmCmd = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
  const buildResult = run(pnpmCmd, ['--filter', '@dsh-instant/dsh-android-auth', 'run', 'build'], { cwd: ROOT })
  if (buildResult.status !== 0) {
    fail(`failed to build @dsh-instant/dsh-android-auth:\n${buildResult.stdout}\n${buildResult.stderr}`)
  }
  const authTarget = path.join(target, 'dsh-android-auth')
  removeTree(authTarget)
  makeDir(authTarget)
  for (const entry of fs.readdirSync(authDist)) {
    if (!entry.endsWith('.js')) continue
    fs.copyFileSync(path.join(authDist, entry), path.join(authTarget, entry))
  }
  if (!fs.existsSync(path.join(authTarget, 'index.js'))) {
    fail('packages/dsh-android-auth/dist/index.js is missing after build')
  }
}

/**
 * Workspace packages the Android profile resolves from the runtime, hoisted at
 * `stage/node_modules/@dsh-instant/<name>`.
 *
 * A profile bundle is resolved from the installation anchor (app-boot walks
 * `node_modules` up from `@deepseek-ai/dsh/package.json`), and the rows a bundle
 * patch declares resolve through the same chain (`ResolutionService` anchors a
 * row at its declaring manifest). Hoisting every local package here therefore
 * makes both `dsh.profile.bundles` and every `@dsh-instant/*` row load offline,
 * with no pnpm install in the profile and no workspace link on the device.
 *
 * `examples/plugin-e2e-canary` is deliberately absent: the canary is a
 * third-party plugin installed through Plugin Manager at test time and must
 * never ship inside the APK/runtime.
 */
const LOCAL_PACKAGES = [
  { name: '@dsh-instant/dsh-android-app', directory: 'bundle-android-app' },
  { name: '@dsh-instant/dsh-android-client', directory: 'bundle-android-client' },
  { name: '@dsh-instant/dsh-android-auth', directory: 'dsh-android-auth' },
  // Runtime dependency of the bridge (`workspace:*` does not exist on device), so
  // it must be hoisted beside the plugins or Node resolves nothing at import time.
  { name: '@dsh-instant/android-protocol', directory: 'android-protocol' },
  // Task 07/08/09/10 implementation packages: staged into runtime hoisted node_modules.
  { name: '@dsh-instant/dsh-sandbox-android', directory: 'dsh-sandbox-android', optional: true },
  { name: '@dsh-instant/dsh-android-shell', directory: 'dsh-android-shell', optional: true },
  { name: '@dsh-instant/dsh-android', directory: 'dsh-android', optional: true },
  { name: '@dsh-instant/dsh-android-bridge', directory: 'dsh-android-bridge', optional: true },
  { name: '@dsh-instant/dsh-android-notifications', directory: 'dsh-android-notifications', optional: true },
  { name: '@dsh-instant/dsh-remote-transport', directory: 'dsh-remote-transport' },
  { name: '@dsh-instant/dsh-android-remote-hosts', directory: 'dsh-android-remote-hosts' },
  { name: '@dsh-instant/dsh-android-ui', directory: 'dsh-android-ui' },
]

/**
 * Hash the local packages that get staged into the runtime, so a source or
 * bundle-patch edit invalidates the cached archive.
 *
 * The archive identity otherwise only covers the lock, the ABI, and the
 * `runtime-builder/android` scripts; without this digest a rebuilt
 * `packages/bundle-android-app/cordis.patch.yml` (or a rebuilt stub) would be
 * reported "up to date" and the stale copy inside the archive would ship.
 * `node_modules` is skipped (workspace links, not sources); everything else
 * under the package root is hashed by relative path, so deletes and renames
 * change the digest too.
 * @returns a hex sha256 over every local package file.
 */
function localFingerprint() {
  const hash = createHash('sha256')
  const walk = (root, relative) => {
    const entries = fs.readdirSync(path.join(root, relative), { withFileTypes: true })
      .sort((left, right) => left.name.localeCompare(right.name))
    for (const entry of entries) {
      const next = relative === '' ? entry.name : `${relative}/${entry.name}`
      if (entry.name === 'node_modules') continue
      if (entry.isDirectory()) walk(root, next)
      else if (entry.isFile()) {
        hash.update(next)
        hash.update(fs.readFileSync(path.join(root, next)))
      }
    }
  }
  for (const { directory } of LOCAL_PACKAGES) {
    const packageRoot = path.join(ROOT, 'packages', directory)
    hash.update(directory)
    walk(packageRoot, '')
  }
  return hash.digest('hex')
}

/**
 * Build and stage the `@dsh-instant/*` workspace packages into the runtime's
 * hoisted `node_modules`.
 * @param stage - staged runtime root.
 * @returns the staged package names.
 */
const EPHEMERAL_LOOPBACK_DEP_PATTERN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i

/**
 * Rewrite a staged `@dsh-instant/*` package manifest so no `workspace:*` or
 * ephemeral localhost dependency specifiers ever enter the runtime archive.
 */
function sanitizeStagedManifest(manifest, localVersions, packageName) {
  const sanitized = { ...manifest }
  delete sanitized.devDependencies
  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    const deps = sanitized[field]
    if (deps === undefined || deps === null || typeof deps !== 'object') continue
    const next = {}
    for (const [depName, rawSpec] of Object.entries(deps)) {
      const spec = String(rawSpec)
      if (EPHEMERAL_LOOPBACK_DEP_PATTERN.test(spec)) {
        fail(`${packageName} ${field}.${depName} points to an ephemeral localhost URL: ${spec}`)
      }
      if (spec.startsWith('workspace:')) {
        const resolvedVersion = localVersions.get(depName)
        if (resolvedVersion === undefined) {
          fail(`${packageName} ${field}.${depName} uses ${spec} but no staged local version is known`)
        }
        next[depName] = resolvedVersion
      } else {
        next[depName] = spec
      }
    }
    sanitized[field] = next
  }
  return sanitized
}

function stageLocalPackages(stage) {
  const pnpmCmd = process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm'
  const modules = path.join(stage, 'node_modules', '@dsh-instant')
  makeDir(modules)
  const localVersions = new Map()
  for (const { name, directory } of LOCAL_PACKAGES) {
    const manifestPath = path.join(ROOT, 'packages', directory, 'package.json')
    if (fs.existsSync(manifestPath)) {
      const m = readJson(manifestPath)
      if (typeof m.version === 'string' && m.version !== '') localVersions.set(name, m.version)
    }
  }
  const staged = []
  for (const { name, directory, optional = false } of LOCAL_PACKAGES) {
    const packageRoot = path.join(ROOT, 'packages', directory)
    const manifestPath = path.join(packageRoot, 'package.json')
    if (!fs.existsSync(manifestPath)) fail(`local package ${name} is missing at ${packageRoot}`)
    const manifest = readJson(manifestPath)
    if (typeof manifest.scripts?.build === 'string') {
      const result = run(pnpmCmd, ['--filter', name, 'run', 'build'], { cwd: ROOT })
      if (result.status !== 0) {
        const detail = `failed to build ${name}:\n${result.stdout}\n${result.stderr}`
        if (!optional) fail(detail)
        process.stderr.write(`pack-dsh: warning: ${detail}\n`)
        process.stderr.write(`pack-dsh: warning: ${name} left out of the runtime; its profile row will not resolve until it builds\n`)
        continue
      }
    }
    const target = path.join(modules, name.slice(name.lastIndexOf('/') + 1))
    removeTree(target)
    makeDir(target)
    writeJson(path.join(target, 'package.json'), sanitizeStagedManifest(manifest, localVersions, name))
    const dist = path.join(packageRoot, 'dist')
    if (fs.existsSync(dist)) fs.cpSync(dist, path.join(target, 'dist'), { recursive: true })
    // JSON Schema files are read at runtime via `new URL('../schema/…', import.meta.url)`.
    const schema = path.join(packageRoot, 'schema')
    if (fs.existsSync(schema)) fs.cpSync(schema, path.join(target, 'schema'), { recursive: true })
    const patch = path.join(packageRoot, 'cordis.patch.yml')
    if (fs.existsSync(patch)) fs.copyFileSync(patch, path.join(target, 'cordis.patch.yml'))
    const isBundle = manifest.dsh?.bundle !== undefined
    if (isBundle) {
      if (!fs.existsSync(path.join(target, 'cordis.patch.yml'))) fail(`${name} declares dsh.bundle but ships no cordis.patch.yml`)
    } else {
      const entry = path.join(target, 'dist', 'index.js')
      if (!fs.existsSync(entry)) {
        if (optional) {
          removeTree(target)
          process.stderr.write(`pack-dsh: warning: ${name} produced no dist/index.js; left out of the runtime\n`)
          continue
        }
        fail(`${name} has no dist/index.js after build`)
      }
    }
    staged.push(name)
    stageDeclaredModules(stage, packageRoot, manifest)
  }
  process.stdout.write(`staged local packages: ${staged.join(', ')}\n`)
  return staged
}

/**
 * Hoist the runtime dependencies a staged `@dsh-instant/*` package declares into
 * the device tree. `workspace:*` links do not survive packing, and the host
 * runtime only ships its own dependency closure, so anything plain (ajv,
 * ajv-formats, …) would otherwise fail at import time on the device.
 * @param stage - staged runtime root.
 * @param packageRoot - workspace package that is being staged.
 * @param manifest - that package's manifest.
 */
function resolveInstalledModule(from, name) {
  const candidates = [
    path.join(from, 'node_modules', name),
    // pnpm store sibling layout: `.pnpm/<pkg>/node_modules/<pkg>` -> sibling `<dep>`
    path.join(path.dirname(from), name),
    path.join(path.dirname(path.dirname(from)), name),
    path.join(ROOT, 'node_modules', name),
  ]
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate
  }
  return undefined
}

function stageDeclaredModules(stage, packageRoot, manifest) {
  const queue = []
  const pending = Object.keys(manifest.dependencies ?? {})
    .filter((name) => !name.startsWith('@dsh-instant/'))
    .filter((name) => !String(manifest.dependencies[name]).startsWith('workspace:'))
  for (const name of pending) queue.push({ name, from: packageRoot })
  const seen = new Set()
  while (queue.length > 0) {
    const { name, from } = queue.shift()
    if (seen.has(name)) continue
    seen.add(name)
    const target = path.join(stage, 'node_modules', name)
    if (fs.existsSync(target)) continue
    const installed = resolveInstalledModule(from, name)
    if (installed === undefined) {
      fail(`cannot stage runtime dependency ${name}: not installed under ${from}`)
    }
    const source = fs.realpathSync(installed)
    fs.cpSync(source, target, { recursive: true, dereference: true })
    const dependencyManifest = readJson(path.join(source, 'package.json'))
    for (const child of Object.keys(dependencyManifest.dependencies ?? {})) {
      if (child.startsWith('@dsh-instant/')) continue
      if (!fs.existsSync(path.join(stage, 'node_modules', child))) queue.push({ name: child, from: source })
    }
  }
}

/**
 * Build the archive from a staged tree.
 * @param stage - staged runtime root.
 * @param options - parsed CLI options plus `{ lock, target }`.
 */
function packArchive(stage, options) {
  const { lock, target } = options
  const outputDirectory = path.join(HERE, 'out', 'android-assets', 'runtime')
  makeDir(outputDirectory)
  const artifactName = `dsh-runtime-${options.abi}.zip`
  const artifactPath = path.join(outputDirectory, artifactName)

  const stagedFiles = listFiles(stage).filter((name) => name !== MANIFEST_NAME)
  const hashes = new Map()
  const bytes = new Map()
  for (const name of stagedFiles) {
    const data = fs.readFileSync(path.join(stage, name))
    hashes.set(name, createHash('sha256').update(data).digest('hex'))
    bytes.set(name, data.length)
  }
  const keyFiles = {}
  for (const name of KEY_FILES) {
    if (!hashes.has(name)) fail(`key file ${name} is missing from the staged tree`)
    // Objects, not bare digests: the installer compares the extracted byte count as
    // well as the checksum, and a bare digest would silently skip that half.
    keyFiles[name] = { sha256: hashes.get(name), bytes: bytes.get(name) }
  }

  const counts = { files: stagedFiles.length, bytes: [...bytes.values()].reduce((total, value) => total + value, 0) }
  const manifest = {
    manifestVersion: 1,
    dshVersion: lock.dsh.version,
    nodeVersion: lock.node.version,
    nodeEngineRange: lock.dsh.satisfiesEngines,
    pnpmVersion: lock.pnpm.version,
    abi: options.abi,
    destPlatform: target.destOs,
    destCpu: target.destCpu,
    buildTimestamp: new Date().toISOString(),
    localPackages: options.local,
    sha256: treeDigest(stagedFiles.map((name) => [name, { data: fs.readFileSync(path.join(stage, name)) }])),
    counts,
    entry: {
      bootstrap: 'android/host-bootstrap.mjs',
      preload: 'android/preload.mjs',
      pnpm: 'pnpm.mjs',
      dependencies: 'node_modules',
    },
    files: keyFiles,
  }
  writeJson(path.join(stage, MANIFEST_NAME), manifest)

  const entries = listFiles(stage).map((name) => ({
    name,
    data: fs.readFileSync(path.join(stage, name)),
    method: 8,
  }))
  process.stdout.write(`writing ${artifactName} (${entries.length} entries, ${formatBytes(counts.bytes)} uncompressed)\n`)
  writeZip(artifactPath, entries)

  const artifact = {
    name: artifactName,
    bytes: fs.statSync(artifactPath).size,
    sha256: sha256File(artifactPath),
  }
  writeJson(`${artifactPath}.manifest.json`, { manifest, artifact })
  return { artifactPath, artifact, manifest }
}

/**
 * Decide whether the archive on disk still matches the lock and its source.
 * @param artifactPath - archive path.
 * @param options - parsed CLI options plus `{ lock }`.
 */
function isFresh(artifactPath, options) {
  const sidecar = `${artifactPath}.manifest.json`
  if (!fs.existsSync(artifactPath) || !fs.existsSync(sidecar)) return false
  let parsed
  try {
    parsed = readJson(sidecar)
  } catch {
    return false
  }
  const manifest = parsed.manifest ?? {}
  if (manifest.dshVersion !== options.lock.dsh.version) return false
  if (manifest.pnpmVersion !== options.lock.pnpm.version) return false
  if (manifest.abi !== options.abi) return false
  for (const name of fs.readdirSync(path.join(HERE, 'android'))) {
    if (!name.endsWith('.mjs') && !name.endsWith('.yml')) continue
    const source = path.join(HERE, 'android', name)
    const expected = createHash('sha256').update(fs.readFileSync(source)).digest('hex')
    const recorded = manifest.files?.[`android/${name}`]
    const recordedHash = typeof recorded === 'string' ? recorded : recorded?.sha256
    if (recordedHash === undefined || recordedHash !== expected) return false
  }
  const authIndex = path.join(ROOT, 'packages', 'dsh-android-auth', 'dist', 'index.js')
  if (!fs.existsSync(authIndex)) return false
  const authExpected = createHash('sha256').update(fs.readFileSync(authIndex)).digest('hex')
  const authRecorded = manifest.files?.['android/dsh-android-auth/index.js']
  const authRecordedHash = typeof authRecorded === 'string' ? authRecorded : authRecorded?.sha256
  if (authRecordedHash === undefined || authRecordedHash !== authExpected) return false
  if (manifest.localPackages !== options.local) return false
  return parsed.artifact?.sha256 === sha256File(artifactPath)
}

/** Report a byte breakdown by top-level area of the archive. */
function sizeBreakdown(entries) {
  const areas = new Map()
  for (const [name, entry] of entries) {
    let area
    if (name.startsWith('node_modules/@deepseek-ai/')) area = 'node_modules/@deepseek-ai'
    else if (name.startsWith('node_modules/')) area = 'node_modules/third-party'
    else if (name === 'pnpm.mjs' || name === 'worker.js' || name === 'pnpmrc') area = 'pnpm bundle'
    else if (name.startsWith('android/')) area = 'android entry points'
    else area = 'runtime metadata'
    const current = areas.get(area) ?? { files: 0, bytes: 0 }
    areas.set(area, { files: current.files + 1, bytes: current.bytes + entry.data.length })
  }
  return [...areas.entries()].sort((left, right) => right[1].bytes - left[1].bytes)
}

/**
 * Verify an archive against its sidecar, its embedded manifest, the lock, and
 * the prune rules. Prints the size report on success.
 * @param artifactPath - archive path.
 * @param options - parsed CLI options plus `{ lock, target }`.
 */
function verifyArchive(artifactPath, options) {
  const { lock, target } = options
  const problems = []
  const sidecarPath = `${artifactPath}.manifest.json`
  if (!fs.existsSync(artifactPath)) fail(`${path.relative(ROOT, artifactPath)} is missing; run without --skip-build to create it`)
  if (!fs.existsSync(sidecarPath)) fail(`${path.relative(ROOT, sidecarPath)} is missing; the archive has no recorded digest`)

  const sidecar = readJson(sidecarPath)
  const archiveBytes = fs.readFileSync(artifactPath)
  const archiveDigest = createHash('sha256').update(archiveBytes).digest('hex')
  if (sidecar.artifact?.sha256 !== archiveDigest) problems.push(`archive digest ${archiveDigest} does not match the sidecar ${sidecar.artifact?.sha256}`)

  const entries = readZip(archiveBytes)
  const embedded = entries.get(MANIFEST_NAME)
  if (embedded === undefined) fail(`archive has no ${MANIFEST_NAME}`)
  const manifest = JSON.parse(embedded.data.toString('utf8'))

  if (manifest.dshVersion !== lock.dsh.version) problems.push(`dshVersion ${manifest.dshVersion} != lock ${lock.dsh.version}`)
  if (manifest.pnpmVersion !== lock.pnpm.version) problems.push(`pnpmVersion ${manifest.pnpmVersion} != lock ${lock.pnpm.version}`)
  if (manifest.nodeVersion !== lock.node.version) problems.push(`nodeVersion ${manifest.nodeVersion} != lock ${lock.node.version}`)
  if (manifest.abi !== options.abi) problems.push(`abi ${manifest.abi} != requested ${options.abi}`)
  if (manifest.destPlatform !== target.destOs || manifest.destCpu !== target.destCpu) problems.push(`target ${manifest.destPlatform}/${manifest.destCpu} does not match the lock`)
  if (typeof manifest.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(manifest.sha256)) problems.push('manifest sha256 is not a sha256 digest')
  if (typeof manifest.buildTimestamp !== 'string' || Number.isNaN(Date.parse(manifest.buildTimestamp))) problems.push('manifest buildTimestamp is not an ISO timestamp')

  // Re-derive the tree digest from the archive itself: this is what proves the
  // manifest describes this exact byte set rather than a previous build.
  const digest = treeDigest([...entries].map(([name, entry]) => [name, { data: entry.data }]))
  if (digest !== manifest.sha256) problems.push(`tree digest ${digest} does not match the manifest ${manifest.sha256}`)

  for (const [name, expected] of Object.entries(manifest.files ?? {})) {
    const entry = entries.get(name)
    if (entry === undefined) {
      problems.push(`key file ${name} is missing from the archive`)
      continue
    }
    const recorded = typeof expected === 'string' ? expected : expected.sha256
    const actual = createHash('sha256').update(entry.data).digest('hex')
    if (actual !== recorded) problems.push(`key file ${name} does not match its recorded checksum`)
  }
  for (const name of KEY_FILES) {
    if (manifest.files?.[name] === undefined) problems.push(`key file ${name} is not covered by the manifest`)
  }

  const required = [
    'package.json',
    'package-lock.json',
    'pnpm.mjs',
    'android/host-bootstrap.mjs',
    'android/preload.mjs',
    'android/sharp-shim.mjs',
    'android/android-auth.patch.yml',
    'android/dsh-android-auth/index.js',
    'node_modules/@deepseek-ai/dsh/lib/bin.js',
  ]
  for (const name of required) {
    if (!entries.has(name)) problems.push(`required entry ${name} is missing`)
  }

  // Prune residue: any hit means a rule silently stopped working.
  for (const name of entries.keys()) {
    if (/\.map$/.test(name)) problems.push(`source map survived the prune: ${name}`)
    else if (name.startsWith('node_modules/.bin/')) problems.push(`bin shim survived the prune: ${name}`)
    else if (isForeignPrebuild(name, target.platformMarkers)) problems.push(`foreign prebuild survived the prune: ${name}`)
    // The canary is a third-party plugin installed through Plugin Manager at
    // test time; it must never ship inside the runtime.
    else if (name.includes('plugin-e2e-canary')) problems.push(`canary example leaked into the runtime: ${name}`)
  }

  // Dependency hygiene: never ship `workspace:` protocols or ephemeral localhost
  // tarball URLs in runtime manifests or lockfiles.
  for (const [name, entry] of entries) {
    const isTopManifest = name === 'package.json' || name === 'package-lock.json'
    const isLocalManifest = /^node_modules\/@dsh-instant\/[^/]+\/package\.json$/.test(name)
    if (!isTopManifest && !isLocalManifest) continue
    try {
      const parsed = JSON.parse(entry.data.toString('utf8'))
      if (name === 'package-lock.json') {
        for (const [pkgKey, meta] of Object.entries(parsed.packages ?? {})) {
          const resolved = typeof meta?.resolved === 'string' ? meta.resolved : ''
          if (EPHEMERAL_LOOPBACK_DEP_PATTERN.test(resolved)) {
            problems.push(`package-lock.json entry "${pkgKey}" resolves to localhost: ${resolved}`)
          }
        }
      } else {
        for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
          const deps = parsed[field]
          if (deps === undefined || deps === null || typeof deps !== 'object') continue
          for (const [depName, rawSpec] of Object.entries(deps)) {
            const spec = String(rawSpec)
            if (spec.startsWith('workspace:')) {
              problems.push(`${name} ${field}.${depName} still contains unexpanded workspace specifier: ${spec}`)
            }
            if (EPHEMERAL_LOOPBACK_DEP_PATTERN.test(spec)) {
              problems.push(`${name} ${field}.${depName} points to ephemeral localhost URL: ${spec}`)
            }
          }
        }
      }
    } catch (error) {
      problems.push(`${name} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  // The packaged pnpm bundle has to be loadable by the target Node; a syntax
  // check catches a truncated download far cheaper than a device run.
  const pnpmData = entries.get('pnpm.mjs')?.data
  if (pnpmData !== undefined) {
    const temporary = path.join(HERE, '.work', 'pnpm.mjs')
    makeDir(path.dirname(temporary))
    fs.writeFileSync(temporary, pnpmData)
    const checked = run(process.execPath, ['--check', temporary])
    if (checked.status !== 0) problems.push(`pnpm.mjs fails a syntax check: ${checked.stderr.trim().split('\n').slice(-3).join(' ')}`)
    fs.rmSync(temporary, { force: true })
  }

  const reported = {
    artifact: path.relative(ROOT, artifactPath),
    bytes: archiveBytes.length,
    sha256: archiveDigest,
    manifest,
    areas: sizeBreakdown(entries).map(([name, value]) => ({ name, ...value })),
    checks: problems.length === 0 ? 'passed' : 'failed',
    problems,
  }

  if (options.json) {
    process.stdout.write(`${JSON.stringify(reported, null, 2)}\n`)
  } else {
    process.stdout.write(`\nverified ${reported.artifact}\n`)
    process.stdout.write(`  artifact   ${formatBytes(reported.bytes)} (${reported.sha256.slice(0, 16)}…)\n`)
    process.stdout.write(`  dsh        ${manifest.dshVersion}  node ${manifest.nodeVersion}  pnpm ${manifest.pnpmVersion}\n`)
    process.stdout.write(`  entries    ${manifest.counts?.files ?? entries.size} files, ${formatBytes(manifest.counts?.bytes ?? 0)} uncompressed\n`)
    process.stdout.write(`  budget     ${formatBytes(lock.sizeBudgetBytes)}${reported.bytes > lock.sizeBudgetBytes ? '  OVER BUDGET' : '  (within budget)'}\n`)
    process.stdout.write('  areas\n')
    for (const area of reported.areas) {
      process.stdout.write(`    ${area.name.padEnd(26)} ${formatBytes(area.bytes).padStart(10)}  ${String(area.files).padStart(6)} files\n`)
    }
    for (const problem of problems) process.stdout.write(`  FAIL ${problem}\n`)
    process.stdout.write(`  checks     ${reported.checks}\n`)
  }
  if (problems.length > 0) process.exit(1)
  return reported
}

/** Build the archive: install, stage, prune, manifest, zip. */
async function build(options) {
  const { lock, target } = options
  const stage = path.join(HERE, '.work', options.abi, 'stage')
  const started = Date.now()
  const reuse = options.reuseStage && fs.existsSync(path.join(stage, 'node_modules/@deepseek-ai/dsh/package.json'))
  let install = { elapsedSeconds: 0, platformEnforced: true, ignoreScripts: !options.allowScripts }
  if (reuse) {
    process.stdout.write('reusing the staged dependency tree (--reuse-stage)\n')
  } else {
    removeTree(stage)
    makeDir(stage)
    install = installDependencies(stage, { ...options, lock, target })
    stagePnpm(await fetchPnpm(lock), stage)
  }
  stageAndroidScripts(stage)
  stageLocalPackages(stage)

  const savings = prune(stage, { lock, target })
  let prunedBytes = 0
  for (const [rule, bytes] of [...savings.entries()].sort((left, right) => right[1] - left[1])) {
    prunedBytes += bytes
    process.stdout.write(`pruned ${formatBytes(bytes).padStart(10)}  ${rule}\n`)
  }
  process.stdout.write(`pruned ${formatBytes(prunedBytes)} total\n`)

  const packed = packArchive(stage, { ...options, lock, target })
  process.stdout.write(`built in ${((Date.now() - started) / 1000).toFixed(1)}s\n`)
  return { ...packed, install }
}

/** Entry point. */
async function main() {
  const options = parseArgs(process.argv.slice(2))
  const { lock, target } = loadIdentity(options)
  const artifactPath = path.join(HERE, 'out', 'android-assets', 'runtime', `dsh-runtime-${options.abi}.zip`)
  const identity = { ...options, lock, target, local: localFingerprint() }
  const fresh = options.rebuild ? false : isFresh(artifactPath, identity)

  if (!options.verify) {
    if (fresh) process.stdout.write(`${path.relative(ROOT, artifactPath)} is up to date with the lock\n`)
    else await build(identity)
    verifyArchive(artifactPath, identity)
    return
  }
  if (!fresh) {
    if (options.skipBuild) fail(`${path.relative(ROOT, artifactPath)} is missing or stale and --skip-build was given`)
    await build(identity)
  }
  verifyArchive(artifactPath, identity)
}

await main()
