import { WasmProgram } from '@wonderforgelabs/gooey-react'
import { gunzipped } from './gunzipped'
import pages from './generated/pages.wasm.gz?url'

/**
 * ScadBuddy's Gooey pages (`tools/go/gooeypages`, #11784): one program for the tab, loaded by
 * the first page that opens and then kept. Both files are from `pnpm gen:gooey`, so a unit
 * test mocks this module.
 */
export const program = new WasmProgram({
  wasm: async () => {
    const answer = await fetch(pages)
    if (!answer.ok) throw new Error(`the Gooey pages answered ${answer.status}`)
    return gunzipped(await answer.arrayBuffer())
  },
  exec: () => import('./generated/wasm_exec.js'),
})
