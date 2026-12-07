import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PRELOAD_URL = pathToFileURL(path.join(ROOT, 'runtime-builder', 'android', 'preload.mjs')).href;

test('preload.mjs intercepts ESM and CJS @vscode/ripgrep when DSH_RIPGREP_PATH points to an executable', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-preload-rg-'));
  try {
    const fakeRg = path.join(tmpDir, 'libdsh_rg.so');
    fs.writeFileSync(fakeRg, '#!/bin/sh\necho ripgrep 14.1.1\n', 'utf8');

    const script = `
      import { createRequire } from 'node:module';
      const esm = await import('@vscode/ripgrep');
      const req = createRequire(import.meta.url);
      const cjs = req('@vscode/ripgrep');
      process.stdout.write(JSON.stringify({
        esmRgPath: esm.rgPath,
        esmDefaultRgPath: esm.default?.rgPath,
        cjsRgPath: cjs.rgPath,
      }));
    `;

    const stdout = execFileSync(
      process.execPath,
      ['--import', PRELOAD_URL, '--input-type=module', '-e', script],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          DSH_RIPGREP_PATH: fakeRg,
        },
      },
    );

    const result = JSON.parse(stdout);
    assert.equal(result.esmRgPath, fakeRg);
    assert.equal(result.esmDefaultRgPath, fakeRg);
    assert.equal(result.cjsRgPath, fakeRg);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
