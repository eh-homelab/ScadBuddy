import { gzipSync } from 'node:zlib'
import { expect, it } from 'vitest'
import { gunzipped } from './gunzipped'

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
