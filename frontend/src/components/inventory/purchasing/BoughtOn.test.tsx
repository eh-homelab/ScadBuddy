import { render, screen } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { MemoryRouter } from 'react-router'
import { describe, expect, it } from 'vitest'
import { server } from '../../../mocks/server'
import { BoughtOn } from './BoughtOn'
import { useLineInvoices } from './useLineInvoices'

const line = (id: string, position: number) => ({ id, position, unit_cost: '1.5000' })
const INVOICE = { id: 'inv-b', number: 'B-7', invoice_date: '2026-11-20', currency: 'USD', minor_exponent: 2, lines: [line('bl-1', 1), line('bl-2', 2)] }

/** Each line's "Bought on", from one batch read of all of them, as the lot list shows them. */
function Lines({ ids }: { ids: string[] }) {
  const invoices = useLineInvoices(ids)
  return (
    <ul>
      {ids.map((id) => (
        <li key={id}>
          <BoughtOn lineId={id} invoices={invoices} />
        </li>
      ))}
    </ul>
  )
}

const show = (ids: string[]) =>
  render(
    <MemoryRouter>
      <Lines ids={ids} />
    </MemoryRouter>,
  )

describe('BoughtOn (#9006 K3, #9222)', () => {
  it('names each line and its cost from one batch read', async () => {
    const asked: string[][] = []
    server.use(
      http.get('*/api/v1/inventory/invoice-lines/invoices', ({ request }) => {
        const ids = new URL(request.url).searchParams.getAll('ids')
        asked.push(ids)
        return HttpResponse.json({ lines: ids.map((id) => ({ line_id: id, invoice: INVOICE })) })
      }),
    )
    show(['bl-2', 'bl-1'])
    expect(await screen.findByRole('link', { name: 'B-7, line 1' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'B-7, line 2' })).toBeInTheDocument()
    expect(screen.getAllByText(/\$1\.50 each/)).toHaveLength(2)
    expect(asked).toEqual([['bl-1', 'bl-2']])
  })

  it('says "an invoice line" for a line that no invoice holds', async () => {
    server.use(http.get('*/api/v1/inventory/invoice-lines/invoices', () => HttpResponse.json({ lines: [{ line_id: 'gone', invoice: null }] })))
    show(['gone'])
    expect(await screen.findByText('an invoice line')).toBeInTheDocument()
  })

  it('says "an invoice line" when the read fails', async () => {
    server.use(http.get('*/api/v1/inventory/invoice-lines/invoices', () => HttpResponse.json({ status: 503, code: 'unavailable', detail: 'down' }, { status: 503 })))
    show(['bl-1'])
    expect(await screen.findByText('an invoice line')).toBeInTheDocument()
  })
})
