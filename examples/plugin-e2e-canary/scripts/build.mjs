/**
 * Build the canary: compile the host half with the workspace TypeScript and
 * copy the hand-written client ESM next to it.
 *
 * The client half is deliberately plain JavaScript (no JSX, no bundler): the
 * DSH shell owns the single React instance and the module loader evaluates the
 * file as-is, so only the host half needs a compiler. Both outputs land in
 * `dist/`, which is what the packed tarball ships.
 *
 * `tsc` is resolved from the workspace package graph and launched with the
 * running Node instead of shelling out to a globally installed `pnpm`/`tsc`,
 * so `pnpm --filter ... run build` works offline and on Windows.
 */
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

const require = createRequire(import.meta.url)
const typescriptRoot = dirname(require.resolve('typescript/package.json'))
const tsc = join(typescriptRoot, require('typescript/package.json').bin.tsc)

execFileSync(process.execPath, [tsc, '-p', 'tsconfig.json'], { stdio: 'inherit' })
mkdirSync('dist', { recursive: true })
copyFileSync('src/client.js', 'dist/client.js')
