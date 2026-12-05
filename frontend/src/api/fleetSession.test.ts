import { http, HttpResponse } from 'msw'
import { expect, it } from 'vitest'
import { server } from '../mocks/server'
import { readSessionFileText, TEXT_SHOWN_MAX } from './fleetSession'

const CHUNK = 64 * 1024

/** A body of `chunks` chunks of "a", made only as the reader pulls them; `pulled` counts them. */
function lazyBody(chunks: number) {
  const seen = { pulled: 0 }
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (seen.pulled === chunks) return controller.close()
      seen.pulled += 1
      controller.enqueue(new Uint8Array(CHUNK).fill(0x61))
    },
  })
  return { body, seen }
}

it('reads a file over the cap only up to it, and stops the download there (#9451)', async () => {
  const total = (8 * TEXT_SHOWN_MAX) / CHUNK
  const { body, seen } = lazyBody(total)
  server.use(http.get('/api/v1/fleet/sessions/:id/files/content', () => new HttpResponse(body, { headers: { 'Content-Type': 'text/plain' } })))
  const { text, cut } = await readSessionFileText('s1', 'tasks/a.output')
  expect(cut).toBe(true)
  expect(text).toHaveLength(TEXT_SHOWN_MAX)
  expect(seen.pulled).toBeLessThan(total)
})

it('reads a file under the cap whole', async () => {
  const { body } = lazyBody(2)
  server.use(http.get('/api/v1/fleet/sessions/:id/files/content', () => new HttpResponse(body, { headers: { 'Content-Type': 'text/plain' } })))
  expect(await readSessionFileText('s1', 'tasks/a.output')).toEqual({ text: 'a'.repeat(2 * CHUNK), cut: false })
})
