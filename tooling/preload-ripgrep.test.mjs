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

test('preload.mjs intercepts sharp (CJS and ESM) and parses PNG/JPEG/WebP/GIF headers plus pipeline ops', () => {
  const script = `
    import { createRequire } from 'node:module';
    import { parseImageHeader } from ${JSON.stringify(pathToFileURL(path.join(ROOT, 'runtime-builder', 'android', 'sharp-shim.mjs')).href)};

    const calls = [];
    globalThis[Symbol.for('dsh.android.sharpBackend')] = async (buf, opts) => {
      calls.push({ len: buf.length, ...opts });
      return {
        data: Buffer.from('encoded-bytes'),
        info: { format: opts.mode, width: opts.resizeWidth ?? 120, height: opts.resizeHeight ?? 80, size: 13, channels: 3 },
      };
    };

    const req = createRequire(import.meta.url);
    const sharpCjs = req('sharp');
    const sharpEsm = (await import('sharp')).default;

    // Minimal valid 120x80 RGBA PNG header (IHDR + IEND)
    const png = Buffer.alloc(8 + 25 + 12);
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
    png.writeUInt32BE(13, 8);
    png.write('IHDR', 12, 'ascii');
    png.writeUInt32BE(120, 16);
    png.writeUInt32BE(80, 20);
    png[24] = 8; // bitDepth
    png[25] = 6; // RGBA
    png.writeUInt32BE(0, 33);
    png.write('IEND', 37, 'ascii');

    // Minimal JPEG with EXIF Orientation=6 + SOF0 (4000x3000)
    const exifPayload = Buffer.from([
      0x45, 0x78, 0x69, 0x66, 0x00, 0x00, // Exif\\0\\0
      0x49, 0x49, 0x2a, 0x00, 0x08, 0x00, 0x00, 0x00, // little-endian TIFF, IFD0 @ 8
      0x01, 0x00, // 1 entry
      0x12, 0x01, 0x03, 0x00, 0x01, 0x00, 0x00, 0x00, 0x06, 0x00, 0x00, 0x00, // Orientation = 6
    ]);
    const app1 = Buffer.alloc(4 + exifPayload.length);
    app1[0] = 0xff; app1[1] = 0xe1;
    app1.writeUInt16BE(exifPayload.length + 2, 2);
    exifPayload.copy(app1, 4);
    const sof0 = Buffer.from([0xff, 0xc0, 0x00, 0x0b, 0x08, 0x0b, 0xb8, 0x0f, 0xa0, 0x03, 0x01, 0x11, 0x00]); // 4000x3000
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8]), app1, sof0, Buffer.from([0xff, 0xd9])]);

    // Minimal WebP VP8X (alpha + 640x480)
    const webp = Buffer.alloc(30);
    webp.write('RIFF', 0, 'ascii');
    webp.writeUInt32LE(22, 4);
    webp.write('WEBP', 8, 'ascii');
    webp.write('VP8X', 12, 'ascii');
    webp.writeUInt32LE(10, 16);
    webp[20] = 0x10; // alpha flag
    webp[24] = 639 & 0xff; webp[25] = (639 >> 8) & 0xff; webp[26] = 0;
    webp[27] = 479 & 0xff; webp[28] = (479 >> 8) & 0xff; webp[29] = 0;

    // Minimal GIF89a 32x16
    const gif = Buffer.alloc(15);
    gif.write('GIF89a', 0, 'ascii');
    gif.writeUInt16LE(32, 6);
    gif.writeUInt16LE(16, 8);
    gif[14] = 0x3b;

    const pngMeta = await sharpCjs(png).metadata();
    await sharpCjs(png).raw().toBuffer();
    const encoded = await sharpEsm(jpeg)
      .rotate()
      .toColourspace('srgb')
      .resize({ width: 1024, height: 1024, fit: 'inside', withoutEnlargement: true })
      .clone()
      .jpeg({ quality: 75 })
      .toBuffer({ resolveWithObject: true });

    process.stdout.write(JSON.stringify({
      sameExport: sharpCjs === sharpEsm,
      pngMeta,
      jpegMeta: parseImageHeader(jpeg),
      webpMeta: parseImageHeader(webp),
      gifMeta: parseImageHeader(gif),
      encodedInfo: encoded.info,
      calls,
    }));
  `;

  const stdout = execFileSync(
    process.execPath,
    ['--import', PRELOAD_URL, '--input-type=module', '-e', script],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        DSH_PRELOAD_TEST_SHARP: '1',
      },
    },
  );

  const res = JSON.parse(stdout);
  assert.equal(res.sameExport, true);
  assert.equal(res.pngMeta.format, 'png');
  assert.equal(res.pngMeta.width, 120);
  assert.equal(res.pngMeta.height, 80);
  assert.equal(res.pngMeta.hasAlpha, true);
  assert.equal(res.jpegMeta.format, 'jpeg');
  assert.equal(res.jpegMeta.width, 4000);
  assert.equal(res.jpegMeta.height, 3000);
  assert.equal(res.jpegMeta.orientation, 6);
  assert.ok(res.jpegMeta.exif !== undefined);
  assert.equal(res.webpMeta.format, 'webp');
  assert.equal(res.webpMeta.width, 640);
  assert.equal(res.webpMeta.height, 480);
  assert.equal(res.webpMeta.hasAlpha, true);
  assert.equal(res.gifMeta.format, 'gif');
  assert.equal(res.gifMeta.width, 32);
  assert.equal(res.gifMeta.height, 16);
  assert.equal(res.calls.length, 2);
  assert.equal(res.calls[0].mode, 'decode');
  assert.equal(res.calls[1].mode, 'jpeg');
  assert.equal(res.calls[1].rotate, true);
  assert.equal(res.calls[1].orientation, 6);
  assert.equal(res.calls[1].resizeWidth, 1024);
  assert.equal(res.calls[1].quality, 75);
});
