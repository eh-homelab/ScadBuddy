import { http, HttpResponse } from 'msw'
import { describe, expect, it } from 'vitest'
import { server } from '../mocks/server'
import { invoiceImportEnd, invoiceImportGrant, LINE_INVOICES_PER_READ, readLineInvoices } from './purchasing'

describe('invoiceImportGrant', () => {
  it('admits one invoice_confirm of the invoice, for 7 days (flows/grants.py MAX_EXPIRY)', () => {
    const now = new Date('2026-12-04T10:00:00Z')
    expect(invoiceImportGrant('inv-1', now)).toEqual({
      expires_at: '2026-12-11T10:00:00.000Z',
      sessions: false,
      ask_starter_session: false,
      rules: [{ fn: 'tool', tool: 'invoice_confirm', args: [{ path: '/invoice_id', in: ['inv-1'] }], max_calls: 1 }],
    })
  })
})

describe('invoiceImportEnd', () => {
  const head = "{'outcome': 'duplicate', 'invoice_id': 'inv-1', 'reason': None, 'existing_invoice_id': 'inv-0', 'run_id': None, 'session_id': None"

  it("reads the outcome and the holder from the harness's line", () => {
    expect(invoiceImportEnd(`result: ${head}, 'lines': [{'position': 1, 'refill': False, 'quantity': 2}]}`)).toEqual({
      outcome: 'duplicate',
      reason: null,
      existing_invoice_id: 'inv-0',
      run_id: null,
      session_id: null,
    })
  })

  it('reads a result the row cut short, and one after the output lines', () => {
    expect(invoiceImportEnd(`result: ${head}, 'lines': [{'position': 1, 'sku': 'A0`)?.existing_invoice_id).toBe('inv-0')
    expect(invoiceImportEnd(`output:\nresult: one\nresult: ${head}}`)?.outcome).toBe('duplicate')
  })

  it("reads Python's quotes and escapes in a reason", () => {
    const end = invoiceImportEnd(`result: {'outcome': 'left_as_draft', 'reason': "it's \\'refused\\'\\n\\xe9\\u2013"}`)
    expect(end?.reason).toBe("it's 'refused'\né–")
  })

  it('is null for a result that is not an import end', () => {
    expect(invoiceImportEnd(null)).toBeNull()
    expect(invoiceImportEnd('result: 7')).toBeNull()
    expect(invoiceImportEnd("result: {'outcome': 'other'}")).toBeNull()
    expect(invoiceImportEnd('Script error (boom)')).toBeNull()
    expect(invoiceImportEnd("result: {'outcome': 'confirmed', 'reason' None}")).toBeNull()
  })
})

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
