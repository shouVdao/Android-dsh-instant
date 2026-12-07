#!/usr/bin/env node
/**
 * Release APK purity, signing, packaging, and security gate (Task 11 §2.2 & §5.1).
 *
 * Verifies:
 *  1. `apksigner verify --verbose --print-certs` succeeds and signer is NOT Android Debug
 *     (unless `--allow-debug-cert` is explicitly passed);
 *  2. `aapt2 dump badging` / `xmltree` confirms:
 *       - `debuggable=false` (`application-debuggable` absent)
 *       - `targetSdk >= 35`
 *       - `extractNativeLibs=true` (`useLegacyPackaging = true`)
 *  3. ABI purity: `lib/` contains ONLY the expected ABI (`arm64-v8a` by default),
 *     zero foreign-ABI `.so` files, and zero debug-only `libdsh_test_addon.so`;
 *  4. Secret hygiene: zero `.env`, `*.jks`, `*.keystore`, `*.pem`, `key.properties`,
 *     `id_rsa`, `id_ed25519`, or private-key PEM headers inside the APK or bundled
 *     runtime zip;
 *  5. Lightweight APK discipline (D2): zero bundled Linux rootfs (`*.tar.zst`, `rootfs`),
 *     exact size in MiB reported, enforced below `--max-mb` (default 160 MiB).
 *
 * Usage:
 *   node tooling/verify-release-apk.mjs <path-to-apk> [--abi arm64-v8a] [--max-mb 160] [--json]
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const FORBIDDEN_SECRET_PATTERNS = [
  /(^|\/)\.env(\.[^/]+)?$/i,
  /(^|\/)key\.properties$/i,
  /\.(jks|keystore|p12|pfx)$/i,
  /(^|\/)(id_rsa|id_ed25519|id_ecdsa)(\.priv)?$/i,
  /(^|\/)[^/]*private[^/]*\.(pem|key)$/i,
];

const FORBIDDEN_ROOTFS_PATTERNS = [
  /linux-userland-rootfs/i,
  /\.tar\.zst$/i,
  /alpine-minirootfs/i,
  /(^|\/)rootfs(\/|$)/i,
];

const DEBUG_ONLY_LIBS = new Set(['libdsh_test_addon.so']);

const EPHEMERAL_LOOPBACK_URL_PATTERN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/|$)/i;

/**
 * Audit a runtime `package.json` or `package-lock.json` text for dependency
 * specs that break on-device Plugin Manager installs (`workspace:*` or
 * ephemeral `http://localhost` / `http://127.0.0.1` tarball URLs).
 */
export function auditRuntimePackageManifest(entryName, jsonText) {
  const problems = [];
  let parsed;
  try {
    parsed = JSON.parse(jsonText);
  } catch (error) {
    problems.push(`Invalid JSON in ${entryName}: ${error instanceof Error ? error.message : String(error)}`);
    return problems;
  }

  if (entryName.endsWith('package-lock.json')) {
    const packages = parsed?.packages;
    if (packages && typeof packages === 'object') {
      for (const [pkgKey, meta] of Object.entries(packages)) {
        const resolved = typeof meta?.resolved === 'string' ? meta.resolved : '';
        if (EPHEMERAL_LOOPBACK_URL_PATTERN.test(resolved)) {
          problems.push(`Ephemeral localhost dependency URL in ${entryName} (${pkgKey}): ${resolved}`);
        }
      }
    }
    return problems;
  }

  for (const field of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    const deps = parsed?.[field];
    if (!deps || typeof deps !== 'object') continue;
    for (const [depName, rawSpec] of Object.entries(deps)) {
      const spec = String(rawSpec);
      if (spec.startsWith('workspace:')) {
        problems.push(`Unexpanded workspace dependency in ${entryName} (${field}.${depName}): ${spec}`);
      }
      if (EPHEMERAL_LOOPBACK_URL_PATTERN.test(spec)) {
        problems.push(`Ephemeral localhost dependency URL in ${entryName} (${field}.${depName}): ${spec}`);
      }
    }
  }
  return problems;
}

/** Parse central directory entry names and sizes from any ZIP/APK buffer. */
export function listZipEntries(buffer) {
  const minEocd = 22;
  let eocd = -1;
  for (let i = buffer.length - minEocd; i >= Math.max(0, buffer.length - 65557); i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('ZIP/APK is missing End-Of-Central-Directory record');

  let count = buffer.readUInt16LE(eocd + 10);
  let centralSize = buffer.readUInt32LE(eocd + 12);
  let centralOffset = buffer.readUInt32LE(eocd + 16);

  // Handle ZIP64 EOCD locator if standard fields are saturated.
  if (count === 0xffff || centralOffset === 0xffffffff || centralSize === 0xffffffff) {
    const loc = eocd - 20;
    if (loc >= 0 && buffer.readUInt32LE(loc) === 0x07064b50) {
      const zip64EocdOffset = Number(buffer.readBigUInt64LE(loc + 8));
      if (buffer.readUInt32LE(zip64EocdOffset) === 0x06064b50) {
        count = Number(buffer.readBigUInt64LE(zip64EocdOffset + 32));
        centralSize = Number(buffer.readBigUInt64LE(zip64EocdOffset + 40));
        centralOffset = Number(buffer.readBigUInt64LE(zip64EocdOffset + 48));
      }
    }
  }

  const entries = [];
  let cursor = centralOffset;
  for (let i = 0; i < count; i += 1) {
    if (buffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error(`Invalid central directory signature at entry ${i}`);
    }
    const method = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const nameLen = buffer.readUInt16LE(cursor + 28);
    const extraLen = buffer.readUInt16LE(cursor + 30);
    const commentLen = buffer.readUInt16LE(cursor + 32);
    const localOffset = buffer.readUInt32LE(cursor + 42);
    const name = buffer.toString('utf8', cursor + 46, cursor + 46 + nameLen);
    entries.push({ name, method, compressedSize, uncompressedSize, localOffset });
    cursor += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

export function extractZipEntry(buffer, entry) {
  const local = entry.localOffset;
  if (buffer.readUInt32LE(local) !== 0x04034b50) {
    throw new Error(`Invalid local header for ${entry.name}`);
  }
  const nameLen = buffer.readUInt16LE(local + 26);
  const extraLen = buffer.readUInt16LE(local + 28);
  const start = local + 30 + nameLen + extraLen;
  const payload = buffer.subarray(start, start + entry.compressedSize);
  if (entry.method === 0) return Buffer.from(payload);
  if (entry.method === 8) return zlib.inflateRawSync(payload);
  throw new Error(`Unsupported compression method ${entry.method} for ${entry.name}`);
}

/** Pure entry audit over APK + optional nested runtime zip entry list. */
export function auditApkEntries(entries, options = {}) {
  const expectedAbi = options.expectedAbi ?? 'arm64-v8a';
  const problems = [];
  const abis = new Set();
  const nativeLibs = [];

  for (const entry of entries) {
    const name = entry.name;
    if (name.startsWith('lib/')) {
      const parts = name.split('/');
      if (parts.length >= 3) {
        const abi = parts[1];
        const libFile = parts[parts.length - 1];
        abis.add(abi);
        nativeLibs.push(name);
        if (abi !== expectedAbi) {
          problems.push(`Unexpected native ABI "${abi}" in ${name} (expected only ${expectedAbi})`);
        }
        if (DEBUG_ONLY_LIBS.has(libFile)) {
          problems.push(`Debug-only native library shipped in release APK: ${name}`);
        }
      }
    }
    for (const pattern of FORBIDDEN_SECRET_PATTERNS) {
      if (pattern.test(name)) {
        problems.push(`Forbidden secret/credential artifact inside APK: ${name}`);
        break;
      }
    }
    for (const pattern of FORBIDDEN_ROOTFS_PATTERNS) {
      if (pattern.test(name)) {
        problems.push(`Forbidden bundled Linux rootfs artifact inside APK: ${name}`);
        break;
      }
    }
  }

  if (abis.size === 0) {
    problems.push(`APK contains no native libraries under lib/${expectedAbi}/`);
  }

  return { problems, abis: [...abis].sort(), nativeLibs: nativeLibs.sort() };
}

/** Parse `aapt2 dump badging` output into structured metadata. */
export function parseAapt2Badging(output) {
  const pkgMatch = /^package:\s+name='([^']+)'\s+versionCode='(\d+)'\s+versionName='([^']*)'/m.exec(output);
  const sdkMatch = /^(?:minSdkVersion|sdkVersion):'(\d+)'/m.exec(output);
  const targetMatch = /^targetSdkVersion:'(\d+)'/m.exec(output);
  const debuggable = /^application-debuggable\b/m.test(output);
  return {
    packageName: pkgMatch?.[1] ?? null,
    versionCode: pkgMatch ? Number.parseInt(pkgMatch[2], 10) : null,
    versionName: pkgMatch?.[3] ?? null,
    minSdk: sdkMatch ? Number.parseInt(sdkMatch[1], 10) : null,
    targetSdk: targetMatch ? Number.parseInt(targetMatch[1], 10) : null,
    debuggable,
  };
}

/** Parse `aapt2 dump xmltree --file AndroidManifest.xml` for extractNativeLibs & debuggable. */
export function parseManifestXmlTree(xmlTree) {
  const extractMatch = /android:extractNativeLibs\([^)]*\)=((?:\(type 0x12\)0x[0-9a-f]+)|true|false)/i.exec(xmlTree);
  const debugMatch = /android:debuggable\([^)]*\)=((?:\(type 0x12\)0x[0-9a-f]+)|true|false)/i.exec(xmlTree);
  const parseBool = (val) => {
    if (val === undefined) return null;
    const lower = val.toLowerCase();
    if (lower === 'true') return true;
    if (lower === 'false') return false;
    const hex = /0x([0-9a-f]+)$/i.exec(lower);
    return hex ? Number.parseInt(hex[1], 16) !== 0 : null;
  };
  return {
    extractNativeLibs: parseBool(extractMatch?.[1]),
    debuggableAttr: parseBool(debugMatch?.[1]) === true,
  };
}

/** Parse `apksigner verify --verbose --print-certs` output. */
export function parseApksignerOutput(output) {
  const verified = /^Verifies\b/m.test(output);
  const v1 = /Verified using v1 scheme.*:\s*true/i.test(output);
  const v2 = /Verified using v2 scheme.*:\s*true/i.test(output);
  const v3 = /Verified using v3 scheme.*:\s*true/i.test(output);
  const dnMatch = /Signer #1 certificate DN:\s*(.+)/i.exec(output);
  const shaMatch = /Signer #1 certificate SHA-256 digest:\s*([0-9a-f]{64})/i.exec(output);
  const dn = dnMatch?.[1]?.trim() ?? null;
  const isDebugCert = dn !== null && /CN=Android Debug/i.test(dn);
  return {
    verified,
    v1,
    v2,
    v3,
    signerDn: dn,
    signerSha256: shaMatch?.[1]?.toLowerCase() ?? null,
    isDebugCert,
  };
}

function locateBuildTool(toolBaseName) {
  const ext = process.platform === 'win32'
    ? (toolBaseName === 'apksigner' ? '.bat' : '.exe')
    : '';
  const candidateName = `${toolBaseName}${ext}`;
  const sdkRoots = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk') : undefined,
    process.env.HOME ? path.join(process.env.HOME, 'Android', 'Sdk') : undefined,
  ].filter(Boolean);

  for (const sdk of sdkRoots) {
    const btDir = path.join(sdk, 'build-tools');
    if (!fs.existsSync(btDir)) continue;
    const versions = fs.readdirSync(btDir).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const ver of versions) {
      const full = path.join(btDir, ver, candidateName);
      if (fs.existsSync(full)) return full;
    }
  }
  return candidateName;
}

function runTool(toolPath, args) {
  const isBat = process.platform === 'win32' && /\.(bat|cmd)$/i.test(toolPath);
  const result = isBat
    ? spawnSync('cmd.exe', ['/d', '/s', '/c', toolPath, ...args], {
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
      })
    : spawnSync(toolPath, args, {
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
      });
  if (result.error) {
    throw new Error(`Failed to execute ${toolPath}: ${result.error.message}`);
  }
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

function parseCliArgs(argv) {
  const opts = {
    apkPath: '',
    expectedAbi: 'arm64-v8a',
    maxMb: 160,
    minTargetSdk: 35,
    allowDebugCert: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--abi') opts.expectedAbi = argv[++i] ?? '';
    else if (arg === '--max-mb') opts.maxMb = Number(argv[++i]);
    else if (arg === '--min-target-sdk') opts.minTargetSdk = Number(argv[++i]);
    else if (arg === '--allow-debug-cert') opts.allowDebugCert = true;
    else if (arg === '--json') opts.json = true;
    else if (!arg.startsWith('-') && opts.apkPath === '') opts.apkPath = arg;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (!opts.apkPath) {
    throw new Error('Usage: node tooling/verify-release-apk.mjs <path-to-apk> [--abi arm64-v8a] [--max-mb 160]');
  }
  return opts;
}

export function verifyApkFile(apkPath, options = {}) {
  const resolvedApk = path.resolve(apkPath);
  if (!fs.existsSync(resolvedApk)) {
    throw new Error(`APK not found: ${resolvedApk}`);
  }

  const expectedAbi = options.expectedAbi ?? 'arm64-v8a';
  const maxMb = options.maxMb ?? 160;
  const minTargetSdk = options.minTargetSdk ?? 35;
  const allowDebugCert = options.allowDebugCert ?? false;

  const apkBuffer = fs.readFileSync(resolvedApk);
  const sizeBytes = apkBuffer.length;
  const sizeMb = Number((sizeBytes / (1024 * 1024)).toFixed(2));
  const sha256 = createHash('sha256').update(apkBuffer).digest('hex');

  const problems = [];
  if (sizeMb > maxMb) {
    problems.push(`APK size ${sizeMb} MiB exceeds budget of ${maxMb} MiB (check for accidentally bundled rootfs)`);
  }

  // 1. Inspect APK entries (and nested runtime zip entries for secret/rootfs hygiene)
  const apkEntries = listZipEntries(apkBuffer);
  const entryAudit = auditApkEntries(apkEntries, { expectedAbi });
  problems.push(...entryAudit.problems);

  for (const entry of apkEntries) {
    if (entry.name.startsWith('assets/runtime/') && entry.name.endsWith('.zip')) {
      const innerBuf = extractZipEntry(apkBuffer, entry);
      const innerEntries = listZipEntries(innerBuf);
      for (const inner of innerEntries) {
        for (const pattern of FORBIDDEN_SECRET_PATTERNS) {
          if (pattern.test(inner.name)) {
            problems.push(`Forbidden secret artifact inside ${entry.name}: ${inner.name}`);
          }
        }
        for (const pattern of FORBIDDEN_ROOTFS_PATTERNS) {
          if (pattern.test(inner.name)) {
            problems.push(`Forbidden rootfs artifact inside ${entry.name}: ${inner.name}`);
          }
        }
        if (
          inner.name === 'package.json' ||
          inner.name === 'package-lock.json' ||
          /^node_modules\/@dsh-instant\/[^/]+\/package\.json$/.test(inner.name)
        ) {
          const text = extractZipEntry(innerBuf, inner).toString('utf8');
          problems.push(...auditRuntimePackageManifest(`${entry.name}!${inner.name}`, text));
        }
      }
    }
  }

  // 2. aapt2 badging + manifest xmltree
  const aapt2 = locateBuildTool('aapt2');
  const badgingRes = runTool(aapt2, ['dump', 'badging', resolvedApk]);
  if (badgingRes.status !== 0) {
    problems.push(`aapt2 dump badging failed: ${badgingRes.stderr.trim() || badgingRes.stdout.trim()}`);
  }
  const badging = parseAapt2Badging(badgingRes.stdout);

  const xmlRes = runTool(aapt2, ['dump', 'xmltree', resolvedApk, '--file', 'AndroidManifest.xml']);
  if (xmlRes.status !== 0) {
    problems.push(`aapt2 dump xmltree failed: ${xmlRes.stderr.trim() || xmlRes.stdout.trim()}`);
  }
  const manifest = parseManifestXmlTree(xmlRes.stdout);

  if (badging.debuggable || manifest.debuggableAttr) {
    problems.push('Release APK must have debuggable=false');
  }
  if (badging.targetSdk === null || badging.targetSdk < minTargetSdk) {
    problems.push(`targetSdk must be >= ${minTargetSdk} (found ${badging.targetSdk})`);
  }
  if (manifest.extractNativeLibs !== true) {
    problems.push(
      `useLegacyPackaging must be true (android:extractNativeLibs=true required, found ${String(manifest.extractNativeLibs)})`,
    );
  }

  // 3. apksigner verify --verbose --print-certs
  const apksigner = locateBuildTool('apksigner');
  const signRes = runTool(apksigner, ['verify', '--verbose', '--print-certs', resolvedApk]);
  const signature = parseApksignerOutput(`${signRes.stdout}\n${signRes.stderr}`);
  if (signRes.status !== 0 || !signature.verified) {
    problems.push(`apksigner verify failed: ${signRes.stderr.trim() || signRes.stdout.trim()}`);
  }
  if (signature.isDebugCert && !allowDebugCert) {
    problems.push(`APK is signed with Android Debug certificate (${signature.signerDn}); use a dedicated release keystore`);
  }

  return {
    ok: problems.length === 0,
    apkPath: resolvedApk,
    sha256,
    sizeBytes,
    sizeMb,
    expectedAbi,
    abis: entryAudit.abis,
    nativeLibs: entryAudit.nativeLibs,
    badging,
    manifest,
    signature,
    problems,
  };
}

if (process.argv[1] !== undefined && import.meta.url === new URL(`file://${process.argv[1].replace(/\\/g, '/')}`).href) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    const report = verifyApkFile(opts.apkPath, opts);
    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(`APK:         ${report.apkPath}`);
      console.log(`SHA-256:     ${report.sha256}`);
      console.log(`Size:        ${report.sizeMb} MiB (${report.sizeBytes} bytes)`);
      console.log(`Package:     ${report.badging.packageName} v${report.badging.versionName} (code ${report.badging.versionCode})`);
      console.log(`SDK:         minSdk=${report.badging.minSdk}, targetSdk=${report.badging.targetSdk}`);
      console.log(`Debuggable:  ${report.badging.debuggable || report.manifest.debuggableAttr}`);
      console.log(`LegacyLibs:  extractNativeLibs=${report.manifest.extractNativeLibs}`);
      console.log(`ABIs:        ${report.abis.join(', ') || '(none)'}`);
      console.log(`Native Libs: ${report.nativeLibs.length} (${report.nativeLibs.map((p) => path.basename(p)).join(', ')})`);
      console.log(`Signature:   verified=${report.signature.verified} (v1=${report.signature.v1}, v2=${report.signature.v2}, v3=${report.signature.v3})`);
      console.log(`Signer DN:   ${report.signature.signerDn ?? '(unknown)'}`);
      console.log(`Signer SHA:  ${report.signature.signerSha256 ?? '(unknown)'}`);
      if (!report.ok) {
        console.error('\nRelease APK verification FAILED:');
        for (const p of report.problems) console.error(`  - ${p}`);
      } else {
        console.log('\nRelease APK verification PASSED.');
      }
    }
    if (!report.ok) process.exitCode = 1;
  } catch (error) {
    console.error(`verify-release-apk error: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
