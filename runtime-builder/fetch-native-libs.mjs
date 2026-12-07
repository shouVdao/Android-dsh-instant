#!/usr/bin/env node
/**
 * Fetch and SHA-256 verify the pinned prebuilt arm64-v8a native binaries
 * (`libdsh_node.so`, `libdsh_bash.so`, `libdsh_busybox.so`, `libdsh_rg.so`,
 * `libdsh_landlock_run.so`, `libdsh_system_addon.so`) into
 * `runtime-builder/out/jniLibs/<abi>/`.
 *
 * Uses `runtime-builder/native-libs.lock.json` as the single source of truth.
 * If all expected `.so` files are already present locally with matching
 * SHA-256 digests, exits immediately without touching the network.
 *
 * Usage:
 *   node runtime-builder/fetch-native-libs.mjs [--abi arm64-v8a]
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LOCK_PATH = path.join(HERE, 'native-libs.lock.json');

function sha256File(filePath) {
  const hash = createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function parseAbi(argv) {
  let abi = 'arm64-v8a';
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--abi') abi = argv[++i] ?? '';
  }
  return abi;
}

function verifyExtractedFiles(destDir, filesSpec) {
  for (const [name, meta] of Object.entries(filesSpec)) {
    const full = path.join(destDir, name);
    if (!fs.existsSync(full)) return { ok: false, reason: `missing ${name}` };
    const actual = sha256File(full);
    if (actual !== meta.sha256) {
      return { ok: false, reason: `${name} sha256 mismatch (${actual} != ${meta.sha256})` };
    }
  }
  return { ok: true };
}

async function downloadFile(url, destPath) {
  const headers = { 'User-Agent': 'android-dsh-instant-release/1' };
  if (process.env.GH_TOKEN) {
    headers['Authorization'] = `Bearer ${process.env.GH_TOKEN}`;
  }
  const response = await fetch(url, { headers, redirect: 'follow' });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status} downloading ${url}`);
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  fs.writeFileSync(destPath, buffer);
}

async function main() {
  const abi = parseAbi(process.argv.slice(2));
  const lock = JSON.parse(fs.readFileSync(LOCK_PATH, 'utf8'));
  if (lock.abi !== abi) {
    throw new Error(`native-libs.lock.json is for ABI ${lock.abi}, requested ${abi}`);
  }

  const destDir = path.join(HERE, 'out', 'jniLibs', abi);
  fs.mkdirSync(destDir, { recursive: true });

  const localCheck = verifyExtractedFiles(destDir, lock.files);
  if (localCheck.ok) {
    console.log(`native-libs (${abi}): all ${Object.keys(lock.files).length} binaries already verified in ${destDir}`);
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-native-libs-'));
  try {
    const archivePath = path.join(tmpDir, lock.archive.name);
    console.log(`native-libs (${abi}): downloading ${lock.archive.url}`);
    await downloadFile(lock.archive.url, archivePath);

    const actualArchiveSha = sha256File(archivePath);
    if (actualArchiveSha !== lock.archive.sha256) {
      throw new Error(
        `Archive SHA-256 mismatch for ${lock.archive.name}: got ${actualArchiveSha}, expected ${lock.archive.sha256}`,
      );
    }

    execFileSync('tar', ['-xzf', archivePath, '-C', destDir], { stdio: 'inherit' });

    const extractedCheck = verifyExtractedFiles(destDir, lock.files);
    if (!extractedCheck.ok) {
      throw new Error(`Post-extract verification failed: ${extractedCheck.reason}`);
    }
    console.log(`native-libs (${abi}): extracted and verified ${Object.keys(lock.files).length} binaries`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

await main();
