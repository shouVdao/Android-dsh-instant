/**
 * Compile the Host half with workspace TypeScript and copy the hand-written
 * browser ESM Client half (`src/client.js`) into `dist/client.js`.
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

const require = createRequire(import.meta.url);
const typescriptRoot = dirname(require.resolve('typescript/package.json'));
const tsc = join(typescriptRoot, require('typescript/package.json').bin.tsc);

execFileSync(process.execPath, [tsc, '-p', 'tsconfig.json'], { stdio: 'inherit' });
mkdirSync('dist', { recursive: true });
copyFileSync('src/client.js', 'dist/client.js');
