#!/usr/bin/env node
/**
 * Mirrors the JSON Schemas owned by `packages/android-protocol` into the Android
 * app's unit-test resources, so Kotlin contract tests validate the exact same
 * documents the TypeScript side ships.
 *
 * Usage:
 *   node tooling/sync-schemas.mjs           # copy schemas
 *   node tooling/sync-schemas.mjs --check   # fail when the copies drift
 */
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const sourceDir = join(repoRoot, 'packages', 'android-protocol', 'schema');
const targetDir = join(repoRoot, 'android', 'app', 'src', 'test', 'resources', 'protocol-schemas');
const checkOnly = process.argv.includes('--check');

async function listSchemas() {
  const entries = await readdir(sourceDir, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.schema.json'))
    .map((entry) => entry.name)
    .sort();
}

async function sync() {
  const schemas = await listSchemas();
  if (schemas.length === 0) {
    throw new Error(`no *.schema.json files found in ${relative(repoRoot, sourceDir)}`);
  }

  const drift = [];
  await mkdir(targetDir, { recursive: true });

  const existing = new Set(
    (await readdir(targetDir, { withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name),
  );

  for (const name of schemas) {
    const sourcePath = join(sourceDir, name);
    const targetPath = join(targetDir, name);
    const source = await readFile(sourcePath, 'utf8');

    if (checkOnly) {
      let target = null;
      try {
        target = await readFile(targetPath, 'utf8');
      } catch {
        target = null;
      }
      if (target !== source) drift.push(name);
      continue;
    }

    await writeFile(targetPath, source, 'utf8');
    console.log(`synced ${name}`);
  }

  if (!checkOnly) {
    const stale = [...existing].filter((name) => name.endsWith('.schema.json') && !schemas.includes(name));
    for (const name of stale) {
      await rm(join(targetDir, name), { force: true });
      console.log(`removed stale ${name}`);
    }
    return;
  }

  const stale = [...existing].filter((name) => name.endsWith('.schema.json') && !schemas.includes(name));
  if (drift.length > 0 || stale.length > 0) {
    for (const name of drift) console.error(`out of date: ${relative(repoRoot, join(targetDir, name))}`);
    for (const name of stale) console.error(`stale copy:  ${relative(repoRoot, join(targetDir, name))}`);
    console.error('run `pnpm run sync:schemas` to refresh the Android copies');
    process.exitCode = 1;
    return;
  }
  console.log(`schemas in sync (${String(schemas.length)} files)`);
}

await sync();
