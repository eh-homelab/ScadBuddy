import { http, HttpResponse } from 'msw'
import { describe, expect, it } from 'vitest'
import { server } from '../mocks/server'
import { LINE_INVOICES_PER_READ, readLineInvoices } from './purchasing'

describe('readLineInvoices', () => {
  it('splits the ids into reads of at most LINE_INVOICES_PER_READ and merges the answers', async () => {
    const reads: string[][] = []
    server.use(
      http.get('/api/v1/inventory/invoice-lines/invoices', ({ request }) => {
        const ids = new URL(request.url).searchParams.getAll('ids')
        reads.push(ids)
        return HttpResponse.json({ lines: ids.map((id) => ({ line_id: id, invoice: null })) })
      }),
    )
    const ids = Array.from({ length: LINE_INVOICES_PER_READ + 1 }, (_, at) => `line-${at}`)

    const answer = await readLineInvoices([...ids, 'line-0'])

    expect(reads).toHaveLength(2)
    for (const read of reads) expect(read.length).toBeLessThanOrEqual(LINE_INVOICES_PER_READ)
    expect(reads.flat().sort()).toEqual([...ids].sort())
    expect([...answer.keys()].sort()).toEqual([...ids].sort())
    expect([...answer.values()].every((invoice) => invoice === null)).toBe(true)
  })

  it('reads nothing for no ids', async () => {
    let reads = 0
    server.use(
      http.get('/api/v1/inventory/invoice-lines/invoices', () => {
        reads += 1
        return HttpResponse.json({ lines: [] })
      }),
    )
    expect((await readLineInvoices([])).size).toBe(0)
    expect(reads).toBe(0)
  })
})
