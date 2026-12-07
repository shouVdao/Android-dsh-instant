import assert from 'node:assert/strict';
import test from 'node:test';

import {
  auditApkEntries,
  auditRuntimePackageManifest,
  parseAapt2Badging,
  parseApksignerOutput,
  parseManifestXmlTree,
} from './verify-release-apk.mjs';

test('auditApkEntries passes pure arm64-v8a release APK', () => {
  const res = auditApkEntries([
    { name: 'AndroidManifest.xml' },
    { name: 'classes.dex' },
    { name: 'assets/runtime/dsh-runtime-arm64-v8a.zip' },
    { name: 'lib/arm64-v8a/libdsh_node.so' },
    { name: 'lib/arm64-v8a/libdsh_bash.so' },
    { name: 'lib/arm64-v8a/libdsh_rg.so' },
    { name: 'lib/arm64-v8a/libdsh_tawcroot.so' },
  ]);
  assert.equal(res.problems.length, 0);
  assert.deepEqual(res.abis, ['arm64-v8a']);
});

test('auditApkEntries rejects foreign ABIs, debug-only libs, secrets, and bundled rootfs', () => {
  const res = auditApkEntries([
    { name: 'lib/arm64-v8a/libdsh_node.so' },
    { name: 'lib/x86_64/libdsh_node.so' },
    { name: 'lib/arm64-v8a/libdsh_test_addon.so' },
    { name: 'assets/.env' },
    { name: 'assets/release.jks' },
    { name: 'assets/linux-userland-rootfs-arm64.tar.zst' },
  ]);
  assert.equal(res.problems.length, 5);
  assert.ok(res.problems.some((p) => p.includes('Unexpected native ABI "x86_64"')));
  assert.ok(res.problems.some((p) => p.includes('libdsh_test_addon.so')));
  assert.ok(res.problems.some((p) => p.includes('.env')));
  assert.ok(res.problems.some((p) => p.includes('release.jks')));
  assert.ok(res.problems.some((p) => p.includes('linux-userland-rootfs')));
});

test('parseAapt2Badging and parseManifestXmlTree detect debuggable, targetSdk, and extractNativeLibs', () => {
  const badging = parseAapt2Badging(`
package: name='dev.dshinstant.app' versionCode='2' versionName='0.1.0'
sdkVersion:'29'
targetSdkVersion:'35'
application-label:'Android-dsh-instant'
`);
  assert.equal(badging.packageName, 'dev.dshinstant.app');
  assert.equal(badging.versionCode, 2);
  assert.equal(badging.targetSdk, 35);
  assert.equal(badging.debuggable, false);

  const debugBadging = parseAapt2Badging(`
package: name='dev.dshinstant.app' versionCode='2' versionName='0.1.0'
targetSdkVersion:'34'
application-debuggable
`);
  assert.equal(debugBadging.debuggable, true);
  assert.equal(debugBadging.targetSdk, 34);

  const xml = parseManifestXmlTree(`
E: application (line=22)
  A: android:extractNativeLibs(0x010104ea)=(type 0x12)0xffffffff
  A: android:debuggable(0x0101000f)=(type 0x12)0x0
`);
  assert.equal(xml.extractNativeLibs, true);
  assert.equal(xml.debuggableAttr, false);
});

test('parseApksignerOutput parses verification schemes and detects Android Debug cert', () => {
  const releaseOut = parseApksignerOutput(`
Verifies
Verified using v1 scheme (JAR signing): true
Verified using v2 scheme (APK Signature Scheme v2): true
Verified using v3 scheme (APK Signature Scheme v3): true
Signer #1 certificate DN: CN=DSH Instant Release, O=DSH Instant
Signer #1 certificate SHA-256 digest: ${'a'.repeat(64)}
`);
  assert.equal(releaseOut.verified, true);
  assert.equal(releaseOut.v1, true);
  assert.equal(releaseOut.v2, true);
  assert.equal(releaseOut.v3, true);
  assert.equal(releaseOut.isDebugCert, false);

  const debugOut = parseApksignerOutput(`
Verifies
Signer #1 certificate DN: C=US, O=Android, CN=Android Debug
Signer #1 certificate SHA-256 digest: ${'b'.repeat(64)}
`);
  assert.equal(debugOut.isDebugCert, true);
});

test('auditRuntimePackageManifest rejects localhost dependency URLs and workspace:* specifiers', () => {
  assert.deepEqual(
    auditRuntimePackageManifest(
      'node_modules/@dsh-instant/dsh-android-app/package.json',
      JSON.stringify({
        name: '@dsh-instant/dsh-android-app',
        dependencies: { '@dsh-instant/dsh-android': '0.1.0-alpha.0' },
      }),
    ),
    [],
  );

  const badManifest = auditRuntimePackageManifest(
    'node_modules/@dsh-instant/dsh-android-app/package.json',
    JSON.stringify({
      name: '@dsh-instant/dsh-android-app',
      dependencies: {
        '@dsh-instant/dsh-android': 'workspace:*',
        'temp-plugin': 'http://127.0.0.1:8765/temp-plugin.tgz',
        'local-plugin': 'http://localhost:3000/local.tgz',
      },
    }),
  );
  assert.equal(badManifest.length, 3);
  assert.ok(badManifest.some((p) => p.includes('workspace:*')));
  assert.ok(badManifest.some((p) => p.includes('127.0.0.1:8765')));
  assert.ok(badManifest.some((p) => p.includes('localhost:3000')));

  const badLock = auditRuntimePackageManifest(
    'package-lock.json',
    JSON.stringify({
      packages: {
        'node_modules/good': { resolved: 'https://registry.npmjs.org/good/-/good-1.0.0.tgz' },
        'node_modules/bad': { resolved: 'http://127.0.0.1:8765/bad.tgz' },
      },
    }),
  );
  assert.equal(badLock.length, 1);
  assert.ok(badLock[0].includes('127.0.0.1:8765'));
});
