import { http, HttpResponse } from 'msw'
import { describe, expect, it } from 'vitest'
import { server } from '../mocks/server'
import { setMockRefill } from '../mocks/features/printerRefill'
import { ApiError } from './client'
import { getPrinterRefill } from './printerRefill'

const ID = '00000000-0000-4000-8000-000000000001'

describe('getPrinterRefill (#9452)', () => {
  it('answers the groups core serves', async () => {
    const answer = await getPrinterRefill(ID)
    expect(answer?.printer_id).toBe(ID)
    expect(answer?.groups[0]?.slots).toHaveLength(2)
  })

  it('is null where core does not serve the area', async () => {
    setMockRefill(ID, 'unserved')
    expect(await getPrinterRefill(ID)).toBeNull()
  })

  it("throws core's own 404 for a printer it does not hold", async () => {
    server.use(
      http.get(`/api/v1/printers/${ID}/refill`, () =>
        HttpResponse.json({ detail: 'no printer has this id', reason: 'printer_not_found' }, { status: 404 }),
      ),
    )
    await expect(getPrinterRefill(ID)).rejects.toBeInstanceOf(ApiError)
  })
})
