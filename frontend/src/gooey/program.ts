import { WasmProgram } from '@wonderforgelabs/gooey-react'
import { download } from './gunzipped'
import pages from './generated/pages.wasm.gz?url'

/**
 * ScadBuddy's Gooey pages (`tools/go/gooeypages`, #11784): one program for the tab, loaded by
 * the first page that opens and then kept. Both files are from `pnpm gen:gooey`, so a unit
 * test mocks this module.
 */
export const program = new WasmProgram({
  wasm: () => download(pages),
  exec: () => import('./generated/wasm_exec.js'),
})
