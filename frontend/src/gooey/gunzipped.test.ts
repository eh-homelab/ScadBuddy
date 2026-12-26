import { gzipSync } from 'node:zlib'
import { afterEach, expect, it, vi } from 'vitest'
import { download, gunzipped } from './gunzipped'

afterEach(() => vi.unstubAllGlobals())

const wasm = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0])

it('unpacks a gzip file', async () => {
  const packed = gzipSync(wasm)
  const file = packed.buffer.slice(packed.byteOffset, packed.byteOffset + packed.byteLength) as ArrayBuffer
  expect(new Uint8Array(await gunzipped(file))).toEqual(wasm)
})

it('leaves a file alone that the browser has unpacked', async () => {
  expect(new Uint8Array(await gunzipped(wasm.buffer))).toEqual(wasm)
  expect((await gunzipped(new ArrayBuffer(0))).byteLength).toBe(0)
})

it('downloads a file and unpacks it', async () => {
  const fetched = vi.fn(async () => new Response(gzipSync(wasm)))
  vi.stubGlobal('fetch', fetched)
  expect(new Uint8Array(await download('/assets/pages.wasm.gz'))).toEqual(wasm)
  expect(fetched).toHaveBeenCalledWith('/assets/pages.wasm.gz')
})

it('says which answer it got when a file cannot be had', async () => {
  vi.stubGlobal('fetch', async () => new Response('gone', { status: 404 }))
  await expect(download('/assets/pages.wasm.gz')).rejects.toThrow('the Gooey pages answered 404')
})
