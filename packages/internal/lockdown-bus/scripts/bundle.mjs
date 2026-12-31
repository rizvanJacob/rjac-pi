import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import process from 'node:process'
import { fileURLToPath, URL } from 'node:url'
import { build } from 'esbuild'

/* global console */
// Hash of the bus source: both extensions built from the same bus source embed the same hash.
const busSource = fileURLToPath(new URL('../src/index.ts', import.meta.url))
const hash = createHash('sha256').update(readFileSync(busSource)).digest('hex')

const positionals = []
const externals = []
const args = process.argv.slice(2)
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--external') externals.push(args[++i])
  else positionals.push(args[i])
}
const [entry, outfile] = positionals

if (!entry || !outfile || externals.some((e) => !e)) {
  console.error('Usage: bundle.mjs <entry> <outfile> [--external <name>]...')
  process.exitCode = 1
} else {
  await build({
    entryPoints: [entry],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    sourcemap: false,
    logLevel: 'warning',
    external: ['@earendil-works/*', 'typebox', ...externals],
    define: { __LOCKDOWN_BUS_HASH__: JSON.stringify(hash) },
  })
  console.log(`bundled ${outfile} (bus ${hash.slice(0, 12)})`)
}
