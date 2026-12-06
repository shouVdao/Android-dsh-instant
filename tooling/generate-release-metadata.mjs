#!/usr/bin/env node
/**
 * Generates `SHA256SUMS.txt` and `latest.json` for a GitHub Release (Task 11 §2.2).
 *
 * Usage:
 *   node tooling/generate-release-metadata.mjs \
 *     --version 0.1.0 \
 *     --version-code 2 \
 *     --base-url https://github.com/shouVdao/Android-dsh-instant/releases/download/v0.1.0 \
 *     --dir dist-release \
 *     --notes "Release notes"
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function sha256File(filePath) {
  const hash = createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function parseArgs(argv) {
  const opts = {
    version: '',
    versionCode: 0,
    minAndroidApi: 29,
    baseUrl: '',
    dir: '',
    notes: '',
    notesFile: '',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--version') opts.version = argv[++i] ?? '';
    else if (a === '--version-code') opts.versionCode = Number.parseInt(argv[++i] ?? '0', 10);
    else if (a === '--min-android-api') opts.minAndroidApi = Number.parseInt(argv[++i] ?? '29', 10);
    else if (a === '--base-url') opts.baseUrl = (argv[++i] ?? '').replace(/\/+$/, '');
    else if (a === '--dir') opts.dir = argv[++i] ?? '';
    else if (a === '--notes') opts.notes = argv[++i] ?? '';
    else if (a === '--notes-file') opts.notesFile = argv[++i] ?? '';
    else throw new Error(`Unknown option: ${a}`);
  }
  if (!opts.version || !opts.versionCode || !opts.baseUrl || !opts.dir) {
    throw new Error('Required flags: --version, --version-code, --base-url, --dir');
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
const releaseDir = path.resolve(opts.dir);
const notes = opts.notesFile ? fs.readFileSync(opts.notesFile, 'utf8').trim() : opts.notes;

const files = fs
  .readdirSync(releaseDir)
  .filter((name) => name.endsWith('.apk') || name.endsWith('.tar.zst'))
  .sort();

if (files.length === 0) {
  throw new Error(`No .apk or .tar.zst assets found in ${releaseDir}`);
}

const checksumLines = [];
const abiAssets = {};
let rootfsAsset = null;

for (const name of files) {
  const full = path.join(releaseDir, name);
  const sha256 = sha256File(full);
  const sizeBytes = fs.statSync(full).size;
  checksumLines.push(`${sha256}  ${name}`);

  if (name.endsWith('-arm64-v8a.apk')) {
    abiAssets['arm64-v8a'] = { name, apkUrl: `${opts.baseUrl}/${name}`, sha256, sizeBytes };
  } else if (name.endsWith('-x86_64.apk')) {
    abiAssets['x86_64'] = { name, apkUrl: `${opts.baseUrl}/${name}`, sha256, sizeBytes };
  } else if (name.endsWith('.tar.zst')) {
    rootfsAsset = { name, url: `${opts.baseUrl}/${name}`, sha256, sizeBytes };
  }
}

const primary = abiAssets['arm64-v8a'] ?? Object.values(abiAssets)[0];
if (!primary) {
  throw new Error('No primary arm64-v8a APK found in release directory');
}

const latest = {
  schema: 1,
  version: opts.version,
  versionCode: opts.versionCode,
  sha256: primary.sha256,
  apkUrl: primary.apkUrl,
  sizeBytes: primary.sizeBytes,
  releaseNotes: notes,
  minAndroidApi: opts.minAndroidApi,
  publishedAt: new Date().toISOString(),
  assets: abiAssets,
  ...(rootfsAsset ? { rootfs: rootfsAsset } : {}),
};

fs.writeFileSync(path.join(releaseDir, 'SHA256SUMS.txt'), `${checksumLines.join('\n')}\n`, 'utf8');
fs.writeFileSync(path.join(releaseDir, 'latest.json'), `${JSON.stringify(latest, null, 2)}\n`, 'utf8');
console.log(`Generated SHA256SUMS.txt (${checksumLines.length} entries) and latest.json for v${opts.version}`);
