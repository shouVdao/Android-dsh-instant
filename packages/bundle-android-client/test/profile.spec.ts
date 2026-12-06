import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = resolve(HERE, '..');
const REPO_ROOT = resolve(PKG_ROOT, '..', '..');

const FORBIDDEN_HEAVY_ROW_IDS = [
  'agent-loop',
  'agent',
  'agent-preset-registry',
  'tool-bash',
  'tool-pwsh',
  'tool-fs',
  'tool-fs-search',
  'tool-web',
  'tool-workflow',
  'session-query-sqlite',
  'session',
  'session-persistence-jsonl',
  'llm',
  'llm-deepseek',
  'llm-deepseek-account',
  'llm-pi-ai',
  'sandbox',
  'sandbox-policy',
  'office-kit',
  'subagent',
  'ptc-runtime',
];

const REQUIRED_CLIENT_ROW_IDS = [
  'webserver',
  'connection',
  'plugin-manager',
  'ui-plugin-manager',
  'dsh-instant-android',
  'dsh-instant-android-bridge',
  'dsh-instant-remote-transport',
  'dsh-instant-remote-hosts',
];

function extractRowIds(yamlText: string): string[] {
  const ids: string[] = [];
  for (const line of yamlText.split(/\r?\n/)) {
    const match = /^\s*-\s+id:\s+([a-z0-9-]+)\s*$/.exec(line);
    if (match?.[1] !== undefined) ids.push(match[1]);
  }
  return ids;
}

describe('bundle-android-client profile composition', () => {
  it('declares required lightweight client rows and excludes heavy agent/tool/sqlite/llm rows', () => {
    const patchYaml = readFileSync(join(PKG_ROOT, 'cordis.patch.yml'), 'utf8');
    const ids = extractRowIds(patchYaml);

    // No duplicate ids.
    expect(new Set(ids).size).toBe(ids.length);

    for (const required of REQUIRED_CLIENT_ROW_IDS) {
      expect(ids, `expected required row "${required}"`).toContain(required);
    }

    for (const forbidden of FORBIDDEN_HEAVY_ROW_IDS) {
      expect(ids, `heavy row "${forbidden}" must NOT be in android-client`).not.toContain(forbidden);
    }
  });

  it('passes dsh --profile android-client --dump-config with zero heavy rows when staged runtime exists', () => {
    const stageRoot = join(REPO_ROOT, 'runtime-builder', '.work', 'arm64-v8a', 'stage');
    const dshBin = join(stageRoot, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
    const stagedBundle = join(stageRoot, 'node_modules', '@dsh-instant', 'dsh-android-client', 'cordis.patch.yml');

    if (!existsSync(dshBin) || !existsSync(stagedBundle)) {
      // Skip live dump-config check on clean CI checkouts without staged runtime;
      // the static patch check above still enforces the exact same row invariants.
      return;
    }

    const fakeHome = mkdtempSync(join(tmpdir(), 'dsh-android-client-dump-'));
    try {
      const profileDir = join(fakeHome, 'profiles', 'android-client');
      mkdirSync(profileDir, { recursive: true });
      writeFileSync(
        join(profileDir, 'package.json'),
        JSON.stringify(
          {
            name: 'dsh-profile-android-client',
            private: true,
            dependencies: {},
            dsh: {
              profile: {
                bundles: ['@dsh-instant/dsh-android-client'],
              },
            },
          },
          null,
          2,
        ) + '\n',
      );
      writeFileSync(join(profileDir, 'cordis.patch.yml'), '[]\n');

      const dumped = execFileSync(
        process.execPath,
        [dshBin, '--profile', 'android-client', '--dump-config'],
        {
          env: { ...process.env, DSH_HOME: fakeHome },
          encoding: 'utf8',
          maxBuffer: 16 * 1024 * 1024,
        },
      );

      const dumpedIds = extractRowIds(dumped);
      expect(dumpedIds.length).toBeGreaterThanOrEqual(REQUIRED_CLIENT_ROW_IDS.length);
      expect(new Set(dumpedIds).size).toBe(dumpedIds.length);

      for (const required of REQUIRED_CLIENT_ROW_IDS) {
        expect(dumpedIds, `dumped config missing "${required}"`).toContain(required);
      }
      for (const forbidden of FORBIDDEN_HEAVY_ROW_IDS) {
        expect(dumpedIds, `dumped config leaked heavy row "${forbidden}"`).not.toContain(forbidden);
      }
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });
});
