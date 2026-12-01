import { render, screen } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { MemoryRouter } from 'react-router'
import { describe, expect, it } from 'vitest'
import { amendInvoice } from '../../../api/purchasing'
import { server } from '../../../mocks/server'
import { BoughtOn } from './BoughtOn'

const line = (id: string, position: number) => ({ id, position, unit_cost: '1.5000' })
const INVOICE = { id: 'inv-b', number: 'B-7', invoice_date: '2026-11-20', currency: 'USD', minor_exponent: 2, lines: [line('bl-1', 1), line('bl-2', 2)] }

describe('BoughtOn (#9006 K3)', () => {
  it('names the line and reads its invoice once for every line of it', async () => {
    const asked: string[] = []
    server.use(
      http.get('*/api/v1/inventory/invoice-lines/:id/invoice', ({ params }) => {
        asked.push(String(params.id))
        return HttpResponse.json(INVOICE)
      }),
    )
    const first = render(
      <MemoryRouter>
        <BoughtOn lineId="bl-1" />
      </MemoryRouter>,
    )
    expect(await screen.findByRole('link', { name: 'B-7, line 1' })).toBeInTheDocument()
    first.unmount()
    render(
      <MemoryRouter>
        <BoughtOn lineId="bl-2" />
      </MemoryRouter>,
    )
    expect(await screen.findByRole('link', { name: 'B-7, line 2' })).toBeInTheDocument()
    expect(asked).toEqual(['bl-1'])
  })

  it('reads the invoice again after an amend, so the line shows its new cost', async () => {
    const asked: string[] = []
    let cost = '1.5000'
    server.use(
      http.get('*/api/v1/inventory/invoice-lines/:id/invoice', ({ params }) => {
        asked.push(String(params.id))
        return HttpResponse.json({ ...INVOICE, id: 'inv-c', number: 'C-1', lines: [{ id: 'cl-1', position: 1, unit_cost: cost }] })
      }),
      http.post('*/api/v1/inventory/invoices/:id/amend', () => HttpResponse.json({ ...INVOICE, changed: [], allocations: [] })),
    )
    const first = render(
      <MemoryRouter>
        <BoughtOn lineId="cl-1" />
      </MemoryRouter>,
    )
    expect(await screen.findByText(/\$1\.50 each/)).toBeInTheDocument()
    first.unmount()
    cost = '1.2500'
    await amendInvoice('inv-c', { subtotal: '1.25', tax: '0', shipping: '0', total: '1.25', lines: [], respread: true })
    render(
      <MemoryRouter>
        <BoughtOn lineId="cl-1" />
      </MemoryRouter>,
    )
    expect(await screen.findByText(/\$1\.25 each/)).toBeInTheDocument()
    expect(asked).toEqual(['cl-1', 'cl-1'])
  })

  it('says "an invoice line" for a line no invoice holds', async () => {
    server.use(http.get('*/api/v1/inventory/invoice-lines/:id/invoice', () => HttpResponse.json({ status: 404, code: 'invoice_line_not_found', detail: 'no invoice line' }, { status: 404 })))
    render(
      <MemoryRouter>
        <BoughtOn lineId="gone" />
      </MemoryRouter>,
    )
    expect(await screen.findByText('an invoice line')).toBeInTheDocument()
  })
})
