import { http } from 'msw'
import { expect, it } from 'vitest'
import { spoolId } from '../mocks/features/filament/seed'
import { server } from '../mocks/server'
import { getPricedSpool, getSpool } from './filament'

it('reads a spool without its suppliers’ prices, except for a view that shows them (#11793)', async () => {
  const prices: (string | null)[] = []
  server.use(
    http.get('/api/v1/filament/spools/:id', ({ request }) => {
      prices.push(new URL(request.url).searchParams.get('prices'))
    }),
  )
  expect((await getSpool(spoolId(1))).number).toBe(1)
  expect(prices).toEqual(['false'])
  expect((await getPricedSpool(spoolId(1))).number).toBe(1)
  expect(prices).toEqual(['false', null])
})
