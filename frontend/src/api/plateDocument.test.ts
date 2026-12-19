import { HttpResponse, http } from 'msw'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { server } from '../mocks/server'
import { PLATE_DOCUMENT } from '../mocks/features/plateDocuments'
import { UNSERVED_RECHECK_MS, plateDocumentsUnserved, readPlateDocument } from './plateDocument'

describe('readPlateDocument (#10817)', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('asks again once an answer that core does not serve the area is old', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-12-19T12:00:00Z'))
    let reads = 0
    let served = false
    server.use(
      http.get('/api/v1/outputs/:id/plate-document', () => {
        reads += 1
        return served ? HttpResponse.json(PLATE_DOCUMENT) : new HttpResponse(null, { status: 404 })
      }),
    )
    const source = { output_id: 'out-1' }

    expect(await readPlateDocument(source)).toBeNull()
    expect(plateDocumentsUnserved()).toBe(true)
    served = true
    vi.setSystemTime(Date.now() + UNSERVED_RECHECK_MS - 1)
    expect(await readPlateDocument(source)).toBeNull()
    expect(reads).toBe(1)

    vi.setSystemTime(Date.now() + 1)
    expect(plateDocumentsUnserved()).toBe(false)
    expect(await readPlateDocument(source)).toEqual(PLATE_DOCUMENT)
    expect(reads).toBe(2)
  })
})
