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

test('preload.mjs handles EACCES on strict DSH_HOME ancestor directory sync without hiding other EACCES errors', () => {
  const script = `
    import fs from 'node:fs';
    import { constants } from 'node:fs';
    import path from 'node:path';

    // Simulate Android EACCES on open(O_RDONLY) before loading preload.
    const realOpen = fs.promises.open.bind(fs.promises);
    const eacces = (p) => Object.assign(new Error('EACCES: permission denied, open ' + p), { code: 'EACCES' });
    const fakeHome = path.resolve('/data/user/0/dev.dshinstant.app/files/dsh-home');
    const ancestor = path.resolve('/data/user/0');
    const unrelated = path.resolve('/etc/shadow');

    fs.promises.open = async (targetPath, flags, mode) => {
      const resolved = path.resolve(String(targetPath));
      if (resolved === ancestor || resolved === unrelated) throw eacces(resolved);
      return realOpen(targetPath, flags, mode);
    };

    process.env.DSH_HOME = fakeHome;
    process.env.DSH_PRELOAD_TEST_FS = '1';
    await import(${JSON.stringify(PRELOAD_URL)});

    const { open } = await import('node:fs/promises');
    const handle = await open(ancestor, constants.O_RDONLY);
    await handle.sync();
    await handle.close();

    let unrelatedCode = null;
    try {
      await open(unrelated, constants.O_RDONLY);
    } catch (err) {
      unrelatedCode = err?.code ?? null;
    }

    let writeAncestorCode = null;
    try {
      await open(ancestor, 'w');
    } catch (err) {
      writeAncestorCode = err?.code ?? null;
    }

    process.stdout.write(JSON.stringify({
      ancestorSynced: true,
      unrelatedCode,
      writeAncestorCode,
    }));
  `;

  const stdout = execFileSync(
    process.execPath,
    ['--input-type=module', '-e', script],
    { encoding: 'utf8' },
  );

  const result = JSON.parse(stdout);
  assert.equal(result.ancestorSynced, true);
  assert.equal(result.unrelatedCode, 'EACCES');
  assert.equal(result.writeAncestorCode, 'EACCES');
});
