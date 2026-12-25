// Writes src/gooey/generated/: ScadBuddy's Gooey pages as one WebAssembly program
// (tools/go/gooeypages, #11784), and the wasm_exec.js of the Go release that built it,
// which runs only a program of its own release. Neither is committed, so `pnpm build` runs
// this first. The lint, the typecheck and the unit tests need neither.
//
// The program is built now with go, unless SCADBUDDY_GOOEY_PAGES names a directory that
// holds `pages.wasm` and `wasm_exec.js` (the Dockerfile's `gooey-pages` stage builds both,
// as the `frontend` stage has no Go).
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { URL, fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'

const repo = fileURLToPath(new URL('../..', import.meta.url))
const out = fileURLToPath(new URL('../src/gooey/generated', import.meta.url))

/** Builds the program into `dir`, beside its wasm_exec.js. The Dockerfile builds it the same way. */
function build(dir) {
  const go = (args, env) => execFileSync('go', args, { cwd: repo, env: { ...process.env, ...env }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] })
  try {
    go(
      ['build', '-trimpath', '-buildvcs=false', '-ldflags=-s -w', '-o', join(dir, 'pages.wasm'), './tools/go/gooeypages/cmd/gooeypages'],
      { GOOS: 'js', GOARCH: 'wasm', GOFLAGS: '-mod=vendor' },
    )
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('the Gooey pages are a Go program: install Go (go.work names the release)', { cause: error })
    throw error
  }
  copyFileSync(join(go(['env', 'GOROOT']).trim(), 'lib/wasm/wasm_exec.js'), join(dir, 'wasm_exec.js'))
}

const given = process.env.SCADBUDDY_GOOEY_PAGES
const dir = given || mkdtempSync(join(tmpdir(), 'gooey-pages-'))
try {
  if (!given) build(dir)
  mkdirSync(out, { recursive: true })
  // No server of ours compresses a file it sends, and this one is four times smaller so.
  writeFileSync(join(out, 'pages.wasm.gz'), gzipSync(readFileSync(join(dir, 'pages.wasm')), { level: 9 }))
  copyFileSync(join(dir, 'wasm_exec.js'), join(out, 'wasm_exec.js'))
} finally {
  if (!given) rmSync(dir, { recursive: true })
}
