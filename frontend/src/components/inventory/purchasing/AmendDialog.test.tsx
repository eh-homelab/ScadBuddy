import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { http, HttpResponse } from 'msw'
import { MemoryRouter } from 'react-router'
import { describe, expect, it, vi } from 'vitest'
import { confirmInvoice, createInvoice, getInvoice, type InvoiceDetail } from '../../../api/purchasing'
import { formatCost } from '../../../lib/decimal'
import { INVENTORY } from '../../../mocks/features/inventorySeed'
import { SUPPLIER } from '../../../mocks/features/purchasingSeed'
import { server } from '../../../mocks/server'
import { choose } from '../../../test/select'
import { AmendDialog } from './AmendDialog'
import type { LineItem } from './invoiceLines'

const INVOICE = {
  id: 'inv-1',
  supplier_id: 'sup-1',
  currency: 'USD',
  minor_exponent: 2,
  status: 'confirmed',
  subtotal: '20.00',
  tax: '0.00',
  shipping: '0.00',
  total: '20.00',
  invoice_date: '2026-09-05',
  lines: [],
} as unknown as InvoiceDetail

const HOOK: LineItem = { id: 'item-hook', name: 'Silver keychain hook', kind_id: 'hardware', tracking: 'lot', uom: 'each', archived_at: null, manufacturer: 'Generic' }

const AMENDED = {
  ...INVOICE,
  allocations: [
    { line_id: 'l1', position: 1, old: '20.00', new: '18.00' },
    { line_id: 'l2', position: 2, old: null, new: '4.00' },
  ],
  changed: [
    { kind: 'lot', id: 'lot-a', line_id: 'l1', old_unit_cost: '200', new_unit_cost: '180' },
    { kind: 'lot', id: 'lot-b', line_id: 'l2', old_unit_cost: '400', new_unit_cost: '400' },
    // A spool's change is its cost per kg in major units, not minor units.
    { kind: 'spool', id: 'spool-a', line_id: 'l1', old_unit_cost: '25.00', new_unit_cost: '23.50' },
  ],
}

function open(onAmended = vi.fn()) {
  const user = userEvent.setup()
  render(
    <MemoryRouter>
      <AmendDialog invoice={INVOICE} items={[HOOK]} kinds={[]} offers={[]} spools={[]} money={(amount) => formatCost(amount, 'USD', 2)} onAmended={onAmended} onClose={() => undefined} />
    </MemoryRouter>,
  )
  return user
}

describe('AmendDialog (#9006 K3)', () => {
  it('sends the amounts as decimal strings with respread, lists what changed, and re-costs each lot once', async () => {
    let body: Record<string, unknown> | null = null
    const recosts: string[] = []
    let failB = true
    server.use(
      http.post('*/api/v1/inventory/invoices/:id/amend', async ({ request }) => {
        body = (await request.json()) as Record<string, unknown>
        return HttpResponse.json(AMENDED)
      }),
      http.post('*/api/v1/inventory/lots/:id/recost', ({ params }) => {
        const lot = String(params.id)
        recosts.push(lot)
        if (lot === 'lot-b' && failB) {
          failB = false
          return HttpResponse.json({ type: 'about:blank', title: 'Busy', status: 409, code: 'recost_busy', detail: 'lot lot-b kept taking new order moves' }, { status: 409 })
        }
        return HttpResponse.json({ lot_id: lot, moves: 0, order_items: [] })
      }),
    )
    const onAmended = vi.fn()
    const user = open(onAmended)
    await user.click(screen.getByRole('button', { name: 'Add line' }))
    await user.type(screen.getByLabelText('Description, line 1'), 'Hooks')
    await user.type(screen.getByLabelText('Unit price, line 1'), '4')
    const total = screen.getByLabelText('total')
    await user.clear(total)
    await user.type(total, '24')
    await user.click(screen.getByRole('radio', { name: /Re-spread over all lines/ }))
    await user.click(screen.getByRole('button', { name: 'Amend invoice' }))

    expect(await screen.findByRole('heading', { name: 'Invoice amended' })).toBeInTheDocument()
    expect(body).toMatchObject({ subtotal: '20.00', tax: '0.00', shipping: '0.00', total: '24', respread: true })
    expect(onAmended).toHaveBeenCalledWith(AMENDED)
    const dialog = screen.getByRole('dialog')
    expect(dialog).toHaveTextContent('Line 1: $20.00 to $18.00')
    expect(dialog).toHaveTextContent('Line 2: new, $4.00')
    expect(within(dialog).getAllByRole('link', { name: 'Lot' })).toHaveLength(2)
    expect(dialog).toHaveTextContent('Lot: $2.00 to $1.80 each')
    expect(dialog).toHaveTextContent('Spool: $25.00/kg to $23.50/kg')

    await user.click(within(dialog).getByRole('button', { name: 'Re-cost past uses' }))
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('kept taking new order moves')
    await user.click(within(dialog).getByRole('button', { name: 'Re-cost past uses' }))
    expect(await within(dialog).findByText('Past uses re-costed.')).toBeInTheDocument()
    // The retry goes on from the lot that failed: lot-a is re-costed once.
    expect(recosts).toEqual(['lot-a', 'lot-b', 'lot-b'])
  })

  it('sends a retry of the same amend under the failed attempt\'s key, and a changed amend under a new one', async () => {
    const keys: string[] = []
    server.use(
      http.post('*/api/v1/inventory/invoices/:id/amend', ({ request }) => {
        keys.push(request.headers.get('Idempotency-Key') ?? '')
        if (keys.length === 1) return HttpResponse.json({ type: 'about:blank', title: 'Conflict', status: 409, code: 'invoice_busy', detail: 'the invoice is busy' }, { status: 409 })
        if (keys.length === 2) return HttpResponse.json({ type: 'about:blank', title: 'Conflict', status: 409, code: 'invoice_busy', detail: 'the invoice is still busy' }, { status: 409 })
        return HttpResponse.json(AMENDED)
      }),
    )
    const user = open()
    const total = screen.getByLabelText('total')
    await user.clear(total)
    await user.type(total, '24')
    await user.click(screen.getByRole('button', { name: 'Amend invoice' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('the invoice is busy')
    await user.click(screen.getByRole('button', { name: 'Amend invoice' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('the invoice is still busy')
    await user.clear(total)
    await user.type(total, '25')
    await user.click(screen.getByRole('button', { name: 'Amend invoice' }))
    expect(await screen.findByRole('heading', { name: 'Invoice amended' })).toBeInTheDocument()
    expect(keys[1]).toBe(keys[0])
    expect(keys[2]).not.toBe(keys[0])
  })

  it('says why new shipping cannot go on personal lines only (#11208)', async () => {
    const draft = await createInvoice({ supplier_id: SUPPLIER.AMAZON, invoice_date: '2026-11-16', currency: 'USD', subtotal: '3', total: '3', lines: [{ description: 'Keychain hooks', quantity: 1, unit_price: '3', item_id: INVENTORY.HOOK }] })
    await confirmInvoice(draft.id)
    const invoice = await getInvoice(draft.id)
    const user = userEvent.setup()
    render(
      <MemoryRouter>
        <AmendDialog invoice={invoice} items={[HOOK]} kinds={[]} offers={[]} spools={[]} money={(amount) => formatCost(amount, 'USD', 2)} onAmended={vi.fn()} onClose={() => undefined} />
      </MemoryRouter>,
    )
    for (const [field, value] of [['subtotal', '5'], ['shipping', '4'], ['total', '9']] as const) {
      await user.clear(screen.getByLabelText(field))
      await user.type(screen.getByLabelText(field), value)
    }
    await user.click(screen.getByRole('button', { name: 'Add line' }))
    await user.type(screen.getByLabelText('Description, line 1'), 'Gift wrap')
    await user.type(screen.getByLabelText('Unit price, line 1'), '2')
    await choose(user, screen.getByRole('combobox', { name: 'Line kind, line 1' }), 'Personal')
    await user.click(screen.getByRole('button', { name: 'Amend invoice' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Every new line is personal, and a personal line takes no shipping, so the new shipping goes on no line. Add a business line, or re-spread over all lines.',
    )
  })

  it('refuses an amount that is not a number and sends nothing', async () => {
    let sent = false
    server.use(
      http.post('*/api/v1/inventory/invoices/:id/amend', () => {
        sent = true
        return HttpResponse.json(AMENDED)
      }),
    )
    const user = open()
    const total = screen.getByLabelText('total')
    await user.clear(total)
    await user.type(total, 'twenty')
    await user.click(screen.getByRole('button', { name: 'Amend invoice' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Enter each amount as a number, such as 12.50.')
    expect(sent).toBe(false)
  })

  it('asks what a $0 line the amend adds is worth when the server names it, then sends the value (#9301)', async () => {
    const bodies: Record<string, unknown>[] = []
    server.use(
      http.post('*/api/v1/inventory/invoices/:id/amend', async ({ request }) => {
        bodies.push((await request.json()) as Record<string, unknown>)
        if (bodies.length > 1) return HttpResponse.json(AMENDED)
        return HttpResponse.json(
          { type: 'https://scadbuddy.dev/problems/inventory/zero_cost_line_needs_value', title: 'Conflict', status: 409, detail: 'line 1 costs 0', code: 'zero_cost_line_needs_value', positions: [1], type_cost_positions: [] },
          { status: 409 },
        )
      }),
    )
    const user = open()
    await user.click(screen.getByRole('button', { name: 'Add line' }))
    await user.type(screen.getByLabelText('Description, line 1'), 'Free hooks')
    await user.type(screen.getByLabelText('Unit price, line 1'), '0')
    const action = screen.getByRole('button', { name: 'Amend invoice' })
    await user.click(action)
    expect(await screen.findByText('Some lines cost nothing: say what each is worth below.')).toBeInTheDocument()
    expect(screen.getByText('Line 1: Free hooks')).toBeInTheDocument()
    expect(action).toBeDisabled()
    expect(screen.getByText('A worth above 0, with at most 2 decimals.')).toBeInTheDocument()
    await user.type(screen.getByLabelText('Worth per pack'), '2.5')
    await user.click(action)
    expect(await screen.findByRole('heading', { name: 'Invoice amended' })).toBeInTheDocument()
    expect(bodies[0]).not.toHaveProperty('zero_cost')
    expect(bodies[1]!.zero_cost).toEqual([{ position: 1, offer_value_minor: 250 }])
  })

  it('offers the stock on hand to a new line and sends what it adopts (#9277)', async () => {
    let asked: unknown = null
    let body: Record<string, unknown> | null = null
    server.use(
      http.post('*/api/v1/inventory/invoices/:id/candidates', async ({ request }) => {
        asked = await request.json()
        const adopt = [{ unit_id: null, lot_id: 'lot-0000aa', item_id: HOOK.id, spool_id: null, costed: false, archived: false, invoice_line_id: null }]
        return HttpResponse.json({ candidates: [{ position: 1, items: [], adopt }] })
      }),
      http.post('*/api/v1/inventory/invoices/:id/amend', async ({ request }) => {
        body = (await request.json()) as Record<string, unknown>
        return HttpResponse.json(AMENDED)
      }),
    )
    const user = open()
    expect(screen.getByRole('dialog')).toHaveTextContent('New lines are received on 2026-09-05')
    await user.click(screen.getByRole('button', { name: 'Add line' }))
    await user.type(screen.getByLabelText('Description, line 1'), 'Hooks')
    await user.type(screen.getByLabelText('Unit price, line 1'), '4')
    await user.click(screen.getByRole('combobox', { name: 'Item, line 1' }))
    await user.type(screen.getByPlaceholderText('Search items'), 'hook')
    await user.click(await screen.findByRole('option', { name: /Silver keychain hook/ }))
    const picker = await screen.findByRole('button', { name: 'Adopts existing stock, line 1' })
    await vi.waitFor(() => expect(picker).toBeEnabled())
    expect(asked).toMatchObject({ lines: [{ description: 'Hooks', item_id: HOOK.id }] })
    await user.click(picker)
    await user.click(screen.getByRole('checkbox', { name: 'Lot …0000aa' }))
    await user.keyboard('{Escape}')
    await user.click(screen.getByRole('button', { name: 'Amend invoice' }))

    expect(await screen.findByRole('heading', { name: 'Invoice amended' })).toBeInTheDocument()
    expect((body!.lines as Record<string, unknown>[])[0]).toMatchObject({ item_id: HOOK.id, adopt_ids: ['lot-0000aa'] })
  })

  it('does not offer a removed row\'s stock to the row that took its place while the read is in flight (#9824)', async () => {
    let release: () => void = () => undefined
    const gate = new Promise<void>((resolve) => (release = resolve))
    server.use(
      http.post('*/api/v1/inventory/invoices/:id/candidates', async ({ request }) => {
        const { lines } = (await request.json()) as { lines: unknown[] }
        if (lines.length < 2) await gate
        const adopt = [{ unit_id: null, lot_id: 'lot-0000aa', item_id: HOOK.id, spool_id: null, costed: false, archived: false, invoice_line_id: null }]
        return HttpResponse.json({ candidates: lines.map((_, at) => ({ position: at + 1, items: [], adopt })) })
      }),
    )
    const user = open()
    for (const n of [1, 2]) {
      await user.click(screen.getByRole('button', { name: 'Add line' }))
      await user.type(screen.getByLabelText(`Description, line ${n}`), `Hooks ${n}`)
      await user.type(screen.getByLabelText(`Unit price, line ${n}`), '4')
      await user.click(screen.getByRole('combobox', { name: `Item, line ${n}` }))
      await user.type(screen.getByPlaceholderText('Search items'), 'hook')
      await user.click(await screen.findByRole('option', { name: /Silver keychain hook/ }))
    }
    await vi.waitFor(() => expect(screen.getByRole('button', { name: 'Adopts existing stock, line 1' })).toBeEnabled())
    await user.click(screen.getByRole('button', { name: 'Remove line 1' }))
    expect(screen.getByRole('button', { name: 'Adopts existing stock, line 1' })).toBeDisabled()
    release()
    await vi.waitFor(() => expect(screen.getByRole('button', { name: 'Adopts existing stock, line 1' })).toBeEnabled())
  })

  it('gives every digit of a unit cost change smaller than the minor unit (#9807)', async () => {
    server.use(
      http.post('*/api/v1/inventory/invoices/:id/amend', () =>
        HttpResponse.json({ ...AMENDED, changed: [{ kind: 'lot', id: 'lot-a', line_id: 'l1', old_unit_cost: '12.34', new_unit_cost: '12.49' }] }),
      ),
    )
    const user = open()
    const total = screen.getByLabelText('total')
    await user.clear(total)
    await user.type(total, '24')
    await user.click(screen.getByRole('button', { name: 'Amend invoice' }))
    expect(await screen.findByRole('heading', { name: 'Invoice amended' })).toBeInTheDocument()
    const dialog = screen.getByRole('dialog')
    expect(dialog).toHaveTextContent('Lot: $0.12 to $0.12 each')
    const [before, after] = within(dialog).getAllByText('$0.12')
    before!.focus()
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Exactly $0.1234')
    after!.focus()
    await vi.waitFor(() => expect(screen.getByRole('tooltip')).toHaveTextContent('Exactly $0.1249'))
  })
})
