import { spawnSync } from 'node:child_process';
import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import zlib from 'node:zlib';

const args = process.argv.slice(2);
const modeIdx = args.indexOf('--mode');
const mode = modeIdx >= 0 ? args[modeIdx + 1] : 'all';

const nativeLibDir = process.env.DSH_NATIVE_LIB_DIR || '';
const spikeDir = process.env.DSH_SPIKE_DIR || process.cwd();
const runtimeDir = process.env.DSH_RUNTIME_DIR || path.join(spikeDir, 'runtime');
const nodeBin = path.join(nativeLibDir, 'libdsh_node.so');
const bashBin = path.join(nativeLibDir, 'libdsh_bash.so');
const rgBin = path.join(nativeLibDir, 'libdsh_rg.so');
const busyboxBin = path.join(nativeLibDir, 'libdsh_busybox.so');
const testAddonBin = path.join(nativeLibDir, 'libdsh_test_addon.so');
const systemAddonBin = path.join(nativeLibDir, 'libdsh_system_addon.so');
const landlockBin = path.join(nativeLibDir, 'libdsh_landlock_run.so');
const pnpmMjs = path.join(runtimeDir, 'pnpm.mjs');
const dshBin = path.join(runtimeDir, 'dsh', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
const shimPath = path.join(spikeDir, 'android-shim.mjs');

const report = {
  mode,
  timestamp: new Date().toISOString(),
  environment: {
    androidRelease: process.env.DSH_ANDROID_RELEASE,
    androidSdk: process.env.DSH_ANDROID_SDK,
    targetSdk: process.env.DSH_TARGET_SDK,
    kernel: process.env.DSH_KERNEL,
    selinuxFromKotlin: process.env.DSH_SELINUX_CONTEXT,
    selinuxFromNode: (() => {
      try {
        return fs.readFileSync('/proc/self/attr/current', 'utf8').replace(/\0/g, '').trim();
      } catch (e) {
        return `error: ${e.message}`;
      }
    })(),
    uid: typeof process.getuid === 'function' ? process.getuid() : null,
    geteuid: typeof process.geteuid === 'function' ? process.geteuid() : null,
    nodeVersion: process.versions.node,
    v8Version: process.versions.v8,
    opensslVersion: process.versions.openssl,
    platform: process.platform,
    arch: process.arch,
    execPath: process.execPath,
    execArgv: process.execArgv,
    tmpdir: os.tmpdir(),
  },
  wxNegativeFromKotlin: (() => {
    try {
      return JSON.parse(process.env.DSH_WX_NEGATIVE_JSON || '{}');
    } catch {
      return null;
    }
  })(),
  checks: {},
};

async function runCheck(name, fn) {
  const t0 = performance.now();
  try {
    const detail = await fn();
    const durationMs = Math.round(performance.now() - t0);
    report.checks[name] = { passed: true, durationMs, detail };
    console.log(`[PASS] ${name} (${durationMs}ms): ${JSON.stringify(detail)}`);
  } catch (err) {
    const durationMs = Math.round(performance.now() - t0);
    const errorInfo = {
      name: err?.name,
      code: err?.code,
      errno: err?.errno,
      message: err?.message ?? String(err),
      stack: err?.stack?.split('\n').slice(0, 6).join('\n'),
    };
    report.checks[name] = { passed: false, durationMs, error: errorInfo };
    console.log(`[FAIL] ${name} (${durationMs}ms): ${errorInfo.message}`);
  }
}

function semverSatisfiesNode(ver) {
  const [maj, min, pat] = ver.split('.').map(Number);
  if (maj === 24) return min > 22 || (min === 22 && pat >= 3);
  if (maj > 26) return true;
  if (maj === 26) return min > 13 || (min === 13 && pat >= 1);
  return false;
}

async function runOfflineMode() {
  await runCheck('5.3.3_offline_pnpm_add', async () => {
    if (!fs.existsSync(pnpmMjs)) throw new Error(`pnpm.mjs missing at ${pnpmMjs}`);
    const offlineDir = path.join(spikeDir, 'pnpm-offline-test');
    fs.rmSync(offlineDir, { recursive: true, force: true });
    fs.mkdirSync(offlineDir, { recursive: true });
    fs.writeFileSync(
      path.join(offlineDir, 'package.json'),
      JSON.stringify({ name: 'spike-offline-test', private: true, version: '1.0.0' }, null, 2),
    );
    const t0 = performance.now();
    const res = spawnSync(
      nodeBin,
      ['--expose-internals', pnpmMjs, 'add', 'is-number@7.0.0'],
      {
        cwd: offlineDir,
        encoding: 'utf8',
        timeout: 45_000,
        env: {
          ...process.env,
          HOME: offlineDir,
          XDG_CACHE_HOME: path.join(offlineDir, 'cache'),
          XDG_DATA_HOME: path.join(offlineDir, 'data'),
          XDG_STATE_HOME: path.join(offlineDir, 'state'),
          pnpm_config_store_dir: path.join(offlineDir, 'store'),
          pnpm_config_package_import_method: 'copy',
          pnpm_config_registry: 'https://registry.npmmirror.com',
          pnpm_config_fetch_retries: '0',
          pnpm_config_fetch_timeout: '8000',
          pnpm_config_manage_package_manager_versions: 'false',
        },
      },
    );
    const elapsedMs = Math.round(performance.now() - t0);
    if (res.signal) {
      throw new Error(`pnpm hung/killed by signal=${res.signal} after ${elapsedMs}ms`);
    }
    if (res.status === 0) {
      throw new Error(`Expected non-zero exit code while offline, got 0! Is phone network still enabled?`);
    }
    return {
      exitCode: res.status,
      elapsedMs,
      timedOut: Boolean(res.error && res.error.code === 'ETIMEDOUT'),
      stdoutTail: (res.stdout || '').trim().slice(-400),
      stderrTail: (res.stderr || '').trim().slice(-400),
    };
  });
}

async function runAllMode() {
  // 5.2.1a: Node version & cold start baseline
  await runCheck('5.2.1_node_version_and_cold_start', async () => {
    const ok = semverSatisfiesNode(process.versions.node);
    if (!ok) throw new Error(`Node ${process.versions.node} does not satisfy ^24.22.3 || >=26.13.1`);
    const coldSamples = [];
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now();
      const r = spawnSync(nodeBin, ['-e', 'process.stdout.write(process.versions.node)'], { encoding: 'utf8' });
      const ms = Math.round(performance.now() - t0);
      if (r.status !== 0) throw new Error(`child node failed: ${r.stderr}`);
      coldSamples.push(ms);
    }
    return {
      version: process.versions.node,
      satisfies: true,
      platform: process.platform,
      arch: process.arch,
      coldStartMs: coldSamples,
    };
  });

  // 5.2.1b: Built-in node:sqlite (memory + disk FTS5)
  await runCheck('5.2.1_node_sqlite_fts5', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const memDb = new DatabaseSync(':memory:');
    memDb.exec('CREATE VIRTUAL TABLE docs USING fts5(title, body);');
    memDb.prepare('INSERT INTO docs(title, body) VALUES (?, ?)').run('hello', 'android node 24 sqlite fts5 works');
    const memRows = memDb.prepare("SELECT title, body FROM docs WHERE docs MATCH 'fts5'").all();
    memDb.close();
    if (memRows.length !== 1) throw new Error(`memory FTS5 expected 1 row, got ${memRows.length}`);

    const dbPath = path.join(spikeDir, 'fts5-disk-test.sqlite');
    fs.rmSync(dbPath, { force: true });
    const diskDb = new DatabaseSync(dbPath);
    diskDb.exec('CREATE VIRTUAL TABLE notes USING fts5(title, content);');
    diskDb.prepare('INSERT INTO notes(title, content) VALUES (?, ?)').run('disk', 'persisted full text search verification');
    const diskRows = diskDb.prepare("SELECT title, content FROM notes WHERE notes MATCH 'persisted'").all();
    diskDb.close();
    if (diskRows.length !== 1) throw new Error(`disk FTS5 expected 1 row, got ${diskRows.length}`);
    return { memoryRows: memRows, diskRows, dbBytes: fs.statSync(dbPath).size };
  });

  // 5.2.1c: Built-in node:zlib Zstd round-trip
  await runCheck('5.2.1_node_zlib_zstd', async () => {
    if (typeof zlib.zstdCompressSync !== 'function' || typeof zlib.zstdDecompressSync !== 'function') {
      throw new Error('zstdCompressSync / zstdDecompressSync not available in node:zlib');
    }
    const sample = Buffer.from('DeepSeek Harness Android Node 24 Zstd round-trip 🚀 '.repeat(200), 'utf8');
    const compressed = zlib.zstdCompressSync(sample);
    const magicHex = compressed.subarray(0, 4).toString('hex');
    if (magicHex !== '28b52ffd') throw new Error(`Unexpected zstd magic: ${magicHex}`);
    const restored = zlib.zstdDecompressSync(compressed);
    if (!sample.equals(restored)) throw new Error('Zstd round-trip bytes mismatch');
    return { inputBytes: sample.length, compressedBytes: compressed.length, magicHex };
  });

  // 5.2.1d: --expose-internals Cordis Loader & app-boot internals check
  await runCheck('5.2.1_expose_internals', async () => {
    const req = createRequire(import.meta.url);
    const esmLoader = req('internal/modules/esm/loader');
    const cjsLoader = req('internal/modules/cjs/loader');
    const helpers = req('internal/modules/helpers');
    const esmUtils = req('internal/modules/esm/utils');
    const esmResolve = req('internal/modules/esm/resolve');
    const cascaded = esmLoader.getOrInitializeCascadedLoader();
    const checks = {
      hasCascadedLoader: Boolean(cascaded),
      hasResolveSync: typeof cascaded?.resolveSync === 'function',
      hasGetOrCreateModuleJob: typeof cascaded?.getOrCreateModuleJob === 'function',
      hasCjsResolveFilename: typeof cjsLoader?.Module?._resolveFilename === 'function',
      hasGetCjsConditions: typeof helpers?.getCjsConditions === 'function',
      hasGetDefaultConditions: typeof esmUtils?.getDefaultConditions === 'function',
      hasDefaultResolve: typeof esmResolve?.defaultResolve === 'function',
    };
    if (!Object.values(checks).every(Boolean)) {
      throw new Error(`Missing required internal APIs: ${JSON.stringify(checks)}`);
    }
    return checks;
  });

  // 5.2.1e: DNS lookup + HTTPS TLS fetch
  await runCheck('5.2.1_dns_and_https_fetch', async () => {
    const deepseekDns = await dns.promises.lookup('api.deepseek.com');
    const localhostV6 = await dns.promises.lookup('localhost', { family: 6 }).catch((e) => ({ error: e.message }));
    const resDeepseek = await fetch('https://api.deepseek.com', { method: 'GET', signal: AbortSignal.timeout(15_000) });
    const resNpm = await fetch('https://registry.npmmirror.com/ms/2.1.3', { signal: AbortSignal.timeout(15_000) });
    const npmJson = await resNpm.json();
    if (npmJson?.name !== 'ms') throw new Error(`Unexpected npmmirror payload`);
    return {
      deepseekDns,
      localhostV6,
      deepseekHttpsStatus: resDeepseek.status,
      npmmirrorHttpsStatus: resNpm.status,
      npmmirrorPackage: `${npmJson.name}@${npmJson.version}`,
    };
  });

  // 5.2.2a: W^X static shell toolchain via child_process.spawnSync
  await runCheck('5.2.2_wx_bash_rg_busybox', async () => {
    const r = spawnSync(
      bashBin,
      ['-c', 'echo ok && which rg && rg --version | head -n 1 && printf "alpha\\nbeta\\n" | grep beta && tar --help 2>&1 | head -n 1'],
      { encoding: 'utf8', timeout: 15_000 },
    );
    if (r.status !== 0) {
      // Diagnostic breakdown to identify exact failing step/signal under Android seccomp
      const probes = {};
      for (const [label, bin, argv] of [
        ['bash_echo', bashBin, ['-c', 'echo ok']],
        ['bash_which', bashBin, ['-c', 'which rg']],
        ['bash_rg_pipe', bashBin, ['-c', 'rg --version | head -n 1']],
        ['direct_rg', rgBin, ['--version']],
        ['direct_tar', path.join(spikeDir, 'bin', 'tar'), ['--help']],
      ]) {
        const p = spawnSync(bin, argv, { encoding: 'utf8', timeout: 5000 });
        probes[label] = { status: p.status, signal: p.signal, err: p.error?.message, out: (p.stdout || '').slice(0, 80), stderr: (p.stderr || '').slice(0, 80) };
      }
      throw new Error(`bash exited status=${r.status} signal=${r.signal} err=${r.error?.message}: stdout=${r.stdout} stderr=${r.stderr} probes=${JSON.stringify(probes)}`);
    }
    const lines = r.stdout.trim().split(/\r?\n/);
    if (lines[0] !== 'ok') throw new Error(`Expected first line 'ok', got ${JSON.stringify(lines)}`);
    if (!lines[1] || !lines[1].includes('rg')) throw new Error(`which rg failed: ${JSON.stringify(lines)}`);

    // Also verify rg actually searches a file
    const probeFile = path.join(spikeDir, 'rg-probe.txt');
    fs.writeFileSync(probeFile, 'alpha\ndsh-android-needle-42\nomega\n');
    const rgRes = spawnSync(rgBin, ['--no-config', '-n', 'needle-42', probeFile], { encoding: 'utf8' });
    if (rgRes.status !== 0 || !rgRes.stdout.includes('dsh-android-needle-42')) {
      throw new Error(`rg search failed: status=${rgRes.status} signal=${rgRes.signal} out=${rgRes.stdout} err=${rgRes.stderr}`);
    }
    return { bashLines: lines, rgSearchOut: rgRes.stdout.trim() };
  });

  // 5.2.2b: Built-in pnpm.mjs add pure JS package with package-import-method=copy
  await runCheck('5.2.2_builtin_pnpm_add_copy', async () => {
    if (!fs.existsSync(pnpmMjs)) throw new Error(`pnpm.mjs missing at ${pnpmMjs}`);
    const ws = path.join(spikeDir, 'pnpm-online-test');
    fs.rmSync(ws, { recursive: true, force: true });
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(
      path.join(ws, 'package.json'),
      JSON.stringify({ name: 'spike-pnpm-test', private: true, version: '1.0.0' }, null, 2),
    );
    const res = spawnSync(
      nodeBin,
      ['--expose-internals', pnpmMjs, 'add', 'ms@2.1.3'],
      {
        cwd: ws,
        encoding: 'utf8',
        timeout: 90_000,
        env: {
          ...process.env,
          HOME: ws,
          XDG_CACHE_HOME: path.join(ws, 'cache'),
          XDG_DATA_HOME: path.join(ws, 'data'),
          XDG_STATE_HOME: path.join(ws, 'state'),
          pnpm_config_store_dir: path.join(ws, 'store'),
          pnpm_config_package_import_method: 'copy',
          pnpm_config_registry: 'https://registry.npmmirror.com',
          pnpm_config_manage_package_manager_versions: 'false',
        },
      },
    );
    if (res.status !== 0) {
      throw new Error(`pnpm add exited ${res.status}: stdout=${res.stdout.slice(-500)} stderr=${res.stderr.slice(-500)}`);
    }
    const msEntry = path.join(ws, 'node_modules', 'ms', 'index.js');
    const imported = await import(pathToFileURL(msEntry).href);
    const msFn = imported.default;
    const val = msFn('2 days');
    if (val !== 172800000) throw new Error(`Unexpected ms('2 days') result: ${val}`);
    return { exitCode: res.status, importedPath: msEntry, msResult: val };
  });

  // 5.3.2 & 2.3.1: Native .node dlopen boundary (filesDir vs nativeLibraryDir) + flock + landlock probe
  await runCheck('5.3.2_dlopen_and_native_system_probes', async () => {
    const out = {
      filesDirDlopen: null,
      nativeLibDirDlopen: null,
      flockAddon: null,
      landlockProbe: null,
    };

    if (fs.existsSync(testAddonBin)) {
      // Control: dlopen from nativeLibraryDir
      try {
        const mod = { exports: {} };
        process.dlopen(mod, testAddonBin);
        out.nativeLibDirDlopen = { loaded: true, ping: mod.exports.ping() };
      } catch (e) {
        out.nativeLibDirDlopen = { loaded: false, code: e.code, message: e.message };
      }

      // Boundary test 5.3.2: copy test .node to writable filesDir and attempt process.dlopen()
      const filesDirNode = path.join(spikeDir, 'test_addon.node');
      fs.copyFileSync(testAddonBin, filesDirNode);
      fs.chmodSync(filesDirNode, 0o644);
      try {
        const mod = { exports: {} };
        process.dlopen(mod, filesDirNode);
        out.filesDirDlopen = { loaded: true, ping: mod.exports.ping(), path: filesDirNode };
      } catch (e) {
        out.filesDirDlopen = { loaded: false, code: e.code, errno: e.errno, message: e.message, path: filesDirNode };
      }
    } else {
      out.filesDirDlopen = { skipped: 'libdsh_test_addon.so missing' };
    }

    // @deepseek-ai/node-addon-system flock probe
    if (fs.existsSync(systemAddonBin)) {
      try {
        const mod = { exports: {} };
        process.dlopen(mod, systemAddonBin);
        const lockFile = path.join(spikeDir, 'flock-probe.lock');
        const fd1 = fs.openSync(lockFile, 'w');
        const fd2 = fs.openSync(lockFile, 'r+');
        const err1 = await new Promise((resolve) => mod.exports.tryLock(fd1, resolve));
        const err2 = await new Promise((resolve) => mod.exports.tryLock(fd2, resolve));
        fs.closeSync(fd1);
        const err3 = await new Promise((resolve) => mod.exports.tryLock(fd2, resolve));
        fs.closeSync(fd2);
        out.flockAddon = {
          loaded: true,
          firstAcquireErrno: err1,
          contentionErrno: err2,
          reacquireAfterCloseErrno: err3,
        };
      } catch (e) {
        out.flockAddon = { loaded: false, code: e.code, message: e.message };
      }
    }

    // @deepseek-ai/node-addon-system landlock-run --probe
    if (fs.existsSync(landlockBin)) {
      const r = spawnSync(landlockBin, ['--probe'], { encoding: 'utf8', timeout: 5000 });
      out.landlockProbe = {
        exitCode: r.status,
        signal: r.signal,
        stdout: (r.stdout || '').trim(),
        stderr: (r.stderr || '').trim(),
      };
    }

    return out;
  });

  // 5.2.3: Upstream @deepseek-ai/dsh --profile headless (--dump-config + 1 round mock LLM + zstd JSONL)
  await runCheck('5.2.3_upstream_dsh_headless', async () => {
    if (!fs.existsSync(dshBin)) throw new Error(`Upstream dsh bin not staged at ${dshBin}`);

    const dshHomeRaw = path.join(spikeDir, 'dsh-home-raw');
    fs.rmSync(dshHomeRaw, { recursive: true, force: true });
    fs.mkdirSync(dshHomeRaw, { recursive: true });

    // Step A: Run 100% unmodified upstream dsh --profile headless (observe real upstream behavior on android)
    const rawDump = spawnSync(
      nodeBin,
      ['--expose-internals', dshBin, '--profile', 'headless', '--dump-config'],
      {
        cwd: spikeDir,
        encoding: 'utf8',
        timeout: 60_000,
        env: {
          ...process.env,
          DSH_HOME: dshHomeRaw,
          DSH_TELEMETRY_DISABLED: '1',
        },
      },
    );
    const rawSessionProbe = spawnSync(
      nodeBin,
      ['--expose-internals', dshBin, '--profile', 'headless', '--permission-mode', 'danger-full-access', 'ping'],
      {
        cwd: spikeDir,
        encoding: 'utf8',
        timeout: 30_000,
        env: {
          ...process.env,
          DSH_HOME: dshHomeRaw,
          DSH_TELEMETRY_DISABLED: '1',
          DEEPSEEK_API_KEY: 'sk-spike-raw-probe',
        },
      },
    );
    const rawResult = {
      dumpConfigExitCode: rawDump.status,
      dumpConfigStdoutLen: (rawDump.stdout || '').length,
      sessionProbeExitCode: rawSessionProbe.status,
      sessionProbeStderrTail: (rawSessionProbe.stderr || '').trim().slice(-800),
    };

    // Step B: Run with --import android-shim.mjs (simulating only the 2 minimal upstream Android PRs, zero upstream file edits)
    const useShim = (rawDump.status !== 0 || rawSessionProbe.status !== 0) && fs.existsSync(shimPath);
    const nodeFlags = useShim
      ? ['--expose-internals', '--import', pathToFileURL(shimPath).href]
      : ['--expose-internals'];

    const dshHome = path.join(spikeDir, 'dsh-home-headless');
    const dshWork = path.join(spikeDir, 'dsh-work');
    fs.rmSync(dshHome, { recursive: true, force: true });
    fs.rmSync(dshWork, { recursive: true, force: true });
    fs.mkdirSync(dshHome, { recursive: true });
    fs.mkdirSync(dshWork, { recursive: true });

    const dumpRes = spawnSync(
      nodeBin,
      [...nodeFlags, dshBin, '--profile', 'headless', '--dump-config'],
      {
        cwd: dshWork,
        encoding: 'utf8',
        timeout: 60_000,
        env: {
          ...process.env,
          DSH_HOME: dshHome,
          DSH_TELEMETRY_DISABLED: '1',
        },
      },
    );
    if (dumpRes.status !== 0) {
      throw new Error(`--dump-config failed (exit=${dumpRes.status}): ${dumpRes.stderr.slice(-800)}`);
    }

    // Start local loopback mock DeepSeek Messages SSE server
    const receivedPaths = [];
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        receivedPaths.push(`${req.method} ${req.url}`);
        if (req.url && req.url.includes('/models')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ data: [] }));
          return;
        }
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache',
          connection: 'keep-alive',
        });
        const events = [
          {
            type: 'message_start',
            message: {
              id: 'msg_spike_android_01',
              type: 'message',
              role: 'assistant',
              model: 'deepseek-flash',
              content: [],
              usage: { input_tokens: 12, output_tokens: 0 },
            },
          },
          { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ANDROID_HEADLESS_OK' } },
          { type: 'content_block_stop', index: 0 },
          {
            type: 'message_delta',
            delta: { stop_reason: 'end_turn', stop_sequence: null },
            usage: { output_tokens: 4 },
          },
          { type: 'message_stop' },
        ];
        for (const ev of events) {
          res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
        }
        res.end();
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const mockBaseUrl = `http://127.0.0.1:${port}`;

    // Wait: run the headless child asynchronously so our event loop can serve the HTTP request!
    const { spawn } = await import('node:child_process');
    const sessionRun = await new Promise((resolve, reject) => {
      const child = spawn(
        nodeBin,
        [...nodeFlags, dshBin, '--profile', 'headless', '--permission-mode', 'danger-full-access', 'Say ANDROID_HEADLESS_OK'],
        {
          cwd: dshWork,
          env: {
            ...process.env,
            DSH_HOME: dshHome,
            DSH_TELEMETRY_DISABLED: '1',
            DEEPSEEK_API_KEY: 'sk-spike-mock-test-key-0000',
            DEEPSEEK_BASE_URL: mockBaseUrl,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
      child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(`headless session timed out after 90s; stderr=${stderr.slice(-500)}`));
      }, 90_000);
      child.on('exit', (code, signal) => {
        clearTimeout(timer);
        resolve({ exitCode: code, signal, stdout, stderr });
      });
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
    await new Promise((resolve) => server.close(resolve));

    if (sessionRun.exitCode !== 0) {
      throw new Error(
        `headless session exited ${sessionRun.exitCode} (signal=${sessionRun.signal}): ` +
        `stdout=${sessionRun.stdout.slice(-400)} stderr=${sessionRun.stderr.slice(-800)}`,
      );
    }

    // Inspect persisted .jsonl.zstd session logs under DSH_HOME/sessions
    const sessionsDir = path.join(dshHome, 'sessions');
    const zstdFiles = [];
    const walk = (d) => {
      if (!fs.existsSync(d)) return;
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, e.name);
        if (e.isDirectory()) walk(full);
        else if (e.name.endsWith('.jsonl.zstd') || e.name.endsWith('.jsonl')) zstdFiles.push(full);
      }
    };
    walk(sessionsDir);
    if (zstdFiles.length === 0) {
      throw new Error(`No session JSONL log files found under ${sessionsDir}`);
    }

    const logFile = zstdFiles.find((f) => f.endsWith('.jsonl.zstd')) || zstdFiles[0];
    const rawBytes = fs.readFileSync(logFile);
    const magicHex = rawBytes.subarray(0, 4).toString('hex');
    let recordTypes = [];
    if (magicHex === '28b52ffd') {
      // Multi-frame zstd: decompress full concatenated stream (Node zlib zstdDecompressSync handles concatenated frames)
      const text = zlib.zstdDecompressSync(rawBytes).toString('utf8');
      recordTypes = text.trim().split('\n').map((l) => {
        try { return JSON.parse(l).type; } catch { return 'parse-err'; }
      });
    }

    return {
      rawUnmodifiedDump: rawResult,
      usedAndroidShim: useShim,
      dumpConfigExitCode: dumpRes.status,
      dumpConfigBytes: dumpRes.stdout.length,
      mockRequests: receivedPaths,
      headlessExitCode: sessionRun.exitCode,
      headlessStdout: sessionRun.stdout.trim(),
      headlessStderrTail: sessionRun.stderr.trim().slice(-300),
      sessionLogPath: logFile,
      sessionLogBytes: rawBytes.length,
      sessionLogMagicHex: magicHex,
      isZstdFrame: magicHex === '28b52ffd',
      decompressedRecordTypes: recordTypes,
    };
  });
}

(async () => {
  if (mode === 'offline') {
    await runOfflineMode();
  } else {
    await runAllMode();
  }

  const outPath = path.join(spikeDir, `report-${mode}.json`);
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2));
  console.log(`SPIKE_REPORT_SAVED=${outPath}`);
  const allPassed = Object.values(report.checks).every((c) => c.passed);
  const wxOk = mode === 'offline' ? true : Boolean(report.wxNegativeFromKotlin?.passed);
  console.log(`SPIKE_SUMMARY mode=${mode} allNodeChecksPassed=${allPassed} wxNegativePassed=${wxOk}`);
  process.exitCode = allPassed && wxOk ? 0 : 1;
})();
