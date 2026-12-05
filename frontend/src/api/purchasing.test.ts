import { http, HttpResponse } from 'msw'
import { describe, expect, it } from 'vitest'
import { server } from '../mocks/server'
import { ApiError } from './client'
import { invoiceImportEnd, invoiceImportGrant, isBuiltinImportFlow, LINE_INVOICES_PER_READ, readLineInvoices, runningImportRun } from './purchasing'

describe('invoiceImportGrant', () => {
  it("admits one invoice_confirm and the owed units' receives of the invoice, for a minute under 7 days (flows/grants.py MAX_EXPIRY)", () => {
    const now = new Date('2026-12-04T10:00:00Z')
    expect(invoiceImportGrant('inv-1', now)).toEqual({
      expires_at: '2026-12-11T09:59:00.000Z',
      sessions: false,
      ask_starter_session: false,
      rules: [
        { fn: 'tool', tool: 'invoice_confirm', args: [{ path: '/invoice_id', in: ['inv-1'] }], max_calls: 1 },
        { fn: 'tool', tool: 'invoice_receive_owed', args: [{ path: '/invoice_id', in: ['inv-1'] }] },
      ],
    })
  })
})

describe('invoiceImportEnd', () => {
  it("reads the outcome and the holder from the run's result_value", () => {
    const value = { outcome: 'duplicate', invoice_id: 'inv-1', reason: null, existing_invoice_id: 'inv-0', run_id: null, session_id: null, lines: [] }
    expect(invoiceImportEnd(value)).toEqual({ outcome: 'duplicate', reason: null, existing_invoice_id: 'inv-0', run_id: null, session_id: null, receive: null })
  })

  it("reads a receive run's fields (#8778), with owed null when the run could not read the lines", () => {
    const value = {
      outcome: 'received',
      invoice_id: 'inv-1',
      reason: null,
      existing_invoice_id: null,
      run_id: null,
      session_id: null,
      lines: [],
      bound: [{ spool_id: 's-1', tray_uuid: 'T1' }],
      unbound: [{ tray_uuid: 'T2', spool_id: null, reason: 'no_spool' }],
      label_spool_ids: ['s-2'],
      owed: [{ position: 2, owed_units: '1.000000' }],
      scan: { matched: 5, expected: 6 },
      counted: { matched: 1, expected: 2 },
    }
    expect(invoiceImportEnd(value)?.receive).toEqual({
      bound: [{ spool_id: 's-1', tray_uuid: 'T1' }],
      unbound: [{ tray_uuid: 'T2', spool_id: null, reason: 'no_spool' }],
      label_spool_ids: ['s-2'],
      owed: [{ position: 2, owed_units: '1.000000' }],
      scan: { matched: 5, expected: 6 },
      counted: { matched: 1, expected: 2 },
    })
    expect(invoiceImportEnd({ ...value, owed: null, counted: null })?.receive).toMatchObject({ owed: null, counted: null })
  })

  it('is null for a value that is not an import end', () => {
    for (const value of [null, undefined, 7, 'confirmed', ['confirmed'], { outcome: 'other' }, { outcome: 3 }]) {
      expect(invoiceImportEnd(value)).toBeNull()
    }
  })
})

describe('isBuiltinImportFlow', () => {
  it("is true only for the build's own author", () => {
    expect(isBuiltinImportFlow({ kind: 'builtin', name: 'invoice-import' })).toBe(true)
    expect(isBuiltinImportFlow({ kind: 'browser' })).toBe(false)
    expect(isBuiltinImportFlow({ kind: 'builtin', name: 'order-fulfilment' })).toBe(false)
    expect(isBuiltinImportFlow({ kind: 'builtin', name: 'invoice-import', principal: 'p' })).toBe(false)
  })
})

describe('runningImportRun', () => {
  it("names the run of an import_running 409 whose holder is a run, and nothing else's", () => {
    const refused = (problem: Record<string, unknown>) => new ApiError({ title: 'Conflict', status: 409, detail: 'held', type: 'import_running', ...problem })
    expect(runningImportRun(refused({ holder: 'run', run_id: 'run-1' }))).toBe('run-1')
    expect(runningImportRun(refused({ holder: 'session', session_id: 's-1' }))).toBeNull()
    expect(runningImportRun(new Error('no'))).toBeNull()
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
