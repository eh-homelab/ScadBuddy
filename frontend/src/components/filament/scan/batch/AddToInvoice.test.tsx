import { screen, waitFor, within } from '@testing-library/react'
import { useState } from 'react'
import { describe, expect, it } from 'vitest'
import { getInvoice, putInvoiceLines, type InvoiceLineIn } from '../../../../api/purchasing'
import { inventoryPaths } from '../../../../lib/inventoryLinks'
import { addRead, emptyBatch, type Batch } from '../../../../lib/batchScan'
import { spoolId, T } from '../../../../mocks/features/filament/seed'
import { INVOICE } from '../../../../mocks/features/purchasingSeed'
import { server } from '../../../../mocks/server'
import { bodyOfLines, draftOfLine } from '../../../inventory/purchasing/invoiceLines'
import { renderPage } from '../../../../test/utils'
import { AddToInvoice } from './AddToInvoice'

const at = '2026-12-02T10:00:00.000Z'

/** Spools S-9 (Gold), S-5 (Polymaker Clear), S-11 (Mistletoe) and S-1 (on a confirmed invoice). */
function batchOf(numbers: number[]): Batch {
  let batch = emptyBatch()
  for (const n of numbers) batch = addRead(batch, { uid: null, code: `S-${n}`, at }, null, { kind: 'spool', code: `S-${n}`, id: spoolId(n), name: null, archived: false }, null).batch
  return { ...batch, phase: 'review', confirmed: true }
}

function Harness({ start }: { start: Batch }) {
  const [batch, setBatch] = useState(start)
  return (
    <>
      <AddToInvoice batch={batch} keys={batch.rows.map((row) => row.key)} onUpdate={(fn) => setBatch(fn)} onDone={() => undefined} />
      <ul aria-label="Rows">
        {batch.rows.map((row) => (
          <li key={row.key}>
            {row.key} {row.marks.map((mark) => `[${mark.kind}: ${mark.text}]`).join(' ')}
          </li>
        ))}
      </ul>
    </>
  )
}

/** The body of each `PUT …/lines` the page sends. */
function puts() {
  const bodies: { id: string; lines: InvoiceLineIn[] }[] = []
  server.events.removeAllListeners('request:start')
  server.events.on('request:start', ({ request }) => {
    const path = new URL(request.url).pathname
    const match = /\/inventory\/invoices\/([^/]+)\/lines$/.exec(path)
    if (request.method === 'PUT' && match) void request.clone().json().then((body: { lines: InvoiceLineIn[] }) => bodies.push({ id: match[1]!, lines: body.lines }))
  })
  return bodies
}

describe('AddToInvoice (#9484)', () => {
  it('lists the drafts first and finds an invoice by number or supplier', async () => {
    const { user } = renderPage(<Harness start={batchOf([9])} />)
    const list = await screen.findByRole('list', { name: 'Invoices' })
    const items = await within(list).findAllByRole('listitem')
    expect(items[0]).toHaveTextContent('Draft')
    expect(items[1]).toHaveTextContent('Draft')
    expect(items.at(-1)).toHaveTextContent('Confirmed')
    expect(within(items.at(-1)!).getByRole('button')).toBeDisabled()
    await user.type(screen.getByRole('searchbox', { name: 'Find an invoice' }), 'micro')
    await waitFor(() => expect(within(list).getAllByRole('listitem')).toHaveLength(1))
    expect(within(list).getByRole('listitem')).toHaveTextContent('Micro Center')
    await user.clear(screen.getByRole('searchbox', { name: 'Find an invoice' }))
    await user.type(screen.getByRole('searchbox', { name: 'Find an invoice' }), '452318')
    await waitFor(() => expect(within(list).getAllByRole('listitem')).toHaveLength(1))
    expect(within(list).getByRole('listitem')).toHaveTextContent('US-452318')
  })

  it('adds a line per type, splits a line over them, and saves the invoice with its own lines', async () => {
    // S-11 is on a line of the other draft already.
    const draftB = await getInvoice(INVOICE.DRAFT_B)
    await putInvoiceLines(INVOICE.DRAFT_B, [...bodyOfLines(draftB.lines.map(draftOfLine)), { description: 'Mistletoe', quantity: 1, unit_price: '15', kind: 'stock', item_id: T.MISTLETOE, adopt_ids: [spoolId(11)] }])
    const sent = puts()
    const { user } = renderPage(<Harness start={batchOf([9, 5, 11, 1])} />)
    await user.click(await screen.findByRole('button', { name: /US-452318/ }))

    const table = await screen.findByRole('table', { name: 'New lines' })
    await waitFor(() => expect(within(table).getAllByRole('row')).toHaveLength(3))
    expect(within(table).getByText(/EL-PLA-SILK-GOLD/)).toBeInTheDocument()
    expect(within(table).getByText(/PM-PETG-CLEAR/)).toBeInTheDocument()
    const kept = screen.getByRole('group', { name: 'Spools on other invoices' })
    expect(within(kept).getByRole('checkbox', { name: /S-11/ })).not.toBeChecked()
    expect(within(kept).getByText(/S-11.*on a draft/)).toBeInTheDocument()
    expect(within(kept).getByText(/S-1\b.*US-441907/)).toBeInTheDocument()
    expect(within(kept).queryByRole('checkbox', { name: /S-1\b/ })).toBeNull()

    const save = screen.getByRole('button', { name: 'Save' })
    expect(save).toBeDisabled()
    await user.selectOptions(screen.getByRole('combobox', { name: 'Split a line' }), screen.getByRole('option', { name: /PLA Basic Jade White/ }))
    const prices = within(table).getAllByRole('textbox', { name: /Unit price/ })
    // 3 × 15.99 = 47.97, shared over two spools.
    expect(prices.map((one) => (one as HTMLInputElement).value)).toEqual(['23.9850', '23.9850'])
    expect(save).toBeEnabled()
    await user.click(save)

    await waitFor(() => expect(sent).toHaveLength(1))
    expect(sent[0]!.id).toBe(INVOICE.DRAFT_A)
    expect(sent[0]!.lines.map((line) => line.description)).toEqual(['PETG HF Translucent Orange', expect.stringMatching(/EL-PLA-SILK-GOLD/), expect.stringMatching(/PM-PETG-CLEAR/)])
    expect(sent[0]!.lines.slice(1).map((line) => [line.item_id, line.adopt_ids, line.kind, line.line_subtotal])).toEqual([
      [T.GOLD, [spoolId(9)], 'stock', '23.9850'],
      [T.POLY_CLEAR, [spoolId(5)], 'stock', '23.9850'],
    ])
    const rows = within(screen.getByRole('list', { name: 'Rows' })).getAllByRole('listitem')
    await waitFor(() => expect(rows[0]).toHaveTextContent('[invoiced: On invoice US-452318]'))
    expect(rows[1]).toHaveTextContent('[invoiced: On invoice US-452318]')
    expect(rows[2]).not.toHaveTextContent('invoiced')
    expect(screen.getByRole('link', { name: 'Open invoice US-452318' })).toHaveAttribute('href', inventoryPaths.invoice(INVOICE.DRAFT_A))
  })

  it('keeps Save off until each new line has a price', async () => {
    const { user } = renderPage(<Harness start={batchOf([9, 5])} />)
    await user.click(await screen.findByRole('button', { name: /US-452318/ }))
    const table = await screen.findByRole('table', { name: 'New lines' })
    const [first, second] = await within(table).findAllByRole('textbox', { name: /Unit price/ })
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    await user.type(first!, '21.50')
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    await user.type(second!, '19')
    expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled()
  })
})
