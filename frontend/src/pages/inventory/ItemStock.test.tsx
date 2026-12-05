import { screen, waitFor, within } from '@testing-library/react'
import { http, HttpResponse } from 'msw'
import { Route, Routes } from 'react-router'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { printRunPoll } from '../../api/client'
import { resetMockState } from '../../mocks/handlers'
import { INVENTORY, inventoryMock, seedLot, settleSlowWrites, slowNextWrite } from '../../mocks/features/inventory'
import { server } from '../../mocks/server'
import { choose } from '../../test/select'
import { renderPage } from '../../test/utils'
import { ItemPage } from './ItemPage'

const interval = printRunPoll.intervalMs

function render(id: string) {
  return renderPage(
    <Routes>
      <Route path="/inventory/items/:id" element={<ItemPage />} />
    </Routes>,
    { route: `/inventory/items/${id}` },
  )
}

const lotRows = () => within(screen.getByRole('table', { name: 'Lots' })).getAllByRole('row')

async function receive(user: ReturnType<typeof render>['user']) {
  await user.click(screen.getByRole('button', { name: 'Receive' }))
  const form = screen.getByRole('form', { name: 'Receive a lot' })
  const qty = within(form).getByLabelText('Quantity')
  await user.clear(qty)
  await user.type(qty, '300')
  return form
}

describe('ItemStock: a write that runs on (#6949 K1)', () => {
  beforeEach(() => {
    resetMockState()
    printRunPoll.intervalMs = 5
  })
  afterEach(() => {
    printRunPoll.intervalMs = interval
  })

  it('a slow receive shows still working and then the lot', async () => {
    const { user } = render(INVENTORY.HOOK)
    await screen.findByRole('table', { name: 'Lots' })
    expect(lotRows()).toHaveLength(2)
    slowNextWrite()
    const form = await receive(user)
    await user.click(within(form).getByRole('button', { name: 'Receive lot' }))

    const still = await within(form).findByRole('status')
    expect(still).toHaveTextContent('Still working')
    const { id } = inventoryMock.slow[0]!
    expect(within(still).getByRole('link')).toHaveAttribute('href', `/activity?q=${encodeURIComponent(id)}`)
    expect(within(form).getByRole('button', { name: 'Receive lot' })).toBeEnabled()

    settleSlowWrites()
    await waitFor(() => expect(lotRows()).toHaveLength(3))
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('a second press reuses the key', async () => {
    const { user } = render(INVENTORY.HOOK)
    await screen.findByRole('table', { name: 'Lots' })
    slowNextWrite()
    const form = await receive(user)
    const button = within(form).getByRole('button', { name: 'Receive lot' })
    await user.click(button)
    await within(form).findByRole('status')
    await user.click(button)
    await waitFor(() => expect(inventoryMock.keys.filter((k) => k.route === 'receiveLot')).toHaveLength(2))
    const [first, second] = inventoryMock.keys.filter((k) => k.route === 'receiveLot')
    expect(first?.key).toBeTruthy()
    expect(second?.key).toBe(first?.key)

    settleSlowWrites()
    await waitFor(() => expect(lotRows()).toHaveLength(3))
  })

  it('an edited form after a 202 sends a new key', async () => {
    const { user } = render(INVENTORY.HOOK)
    await screen.findByRole('table', { name: 'Lots' })
    slowNextWrite(2)
    const form = await receive(user)
    await user.click(within(form).getByRole('button', { name: 'Receive lot' }))
    await within(form).findByRole('status')
    const qty = within(form).getByLabelText('Quantity')
    await user.clear(qty)
    await user.type(qty, '50')
    await user.click(within(form).getByRole('button', { name: 'Receive lot' }))
    await waitFor(() => expect(inventoryMock.keys.filter((k) => k.route === 'receiveLot')).toHaveLength(2))
    const [first, second] = inventoryMock.keys.filter((k) => k.route === 'receiveLot')
    expect(second?.key).not.toBe(first?.key)

    settleSlowWrites()
    await waitFor(() => expect(lotRows()).toHaveLength(4))
  })

  it('says the change was saved when its operation no longer holds the answer', async () => {
    const { user } = render(INVENTORY.HOOK)
    await screen.findByRole('table', { name: 'Lots' })
    slowNextWrite()
    const form = await receive(user)
    await user.click(within(form).getByRole('button', { name: 'Receive lot' }))
    await within(form).findByRole('status')

    settleSlowWrites({ gone: true })
    expect(await screen.findByRole('alert')).toHaveTextContent(/saved, but ScadBuddy no longer has its answer/)
  })

  it("shows a unit's slow status change in its own row only", async () => {
    const { user } = render(INVENTORY.NOZZLE)
    const units = await screen.findByRole('table', { name: 'Units' })
    slowNextWrite()
    await choose(user, within(units).getByRole('combobox', { name: 'Status of HS-0001' }), 'In service')
    const [, first, second] = within(screen.getByRole('table', { name: 'Units' })).getAllByRole('row')
    expect(await within(first!).findByRole('status')).toHaveTextContent('Still working')
    expect(within(second!).queryByRole('status')).toBeNull()

    settleSlowWrites()
    await waitFor(() => expect(screen.queryByRole('status')).toBeNull())
  })
})

describe('ItemStock: "Bought on" (#9222)', () => {
  beforeEach(() => resetMockState())

  it('reads the invoices of lots from several invoices in one batch read', async () => {
    // The seed holds one lot of the hook: a second, from another invoice.
    seedLot(INVENTORY.HOOK, '100', 599, { invoice_line_id: 'line-b' })
    const [lot] = inventoryMock.lots.filter((one) => one.item_id === INVENTORY.HOOK)
    lot!.invoice_line_id = 'line-a'
    const invoice = (id: string, number: string, lineId: string) => ({ id, number, invoice_date: '2026-11-20', currency: 'USD', minor_exponent: 2, lines: [{ id: lineId, position: 1, unit_cost: '0.0599' }] })
    const asked: string[][] = []
    let single = 0
    server.use(
      http.get('*/api/v1/inventory/invoice-lines/invoices', ({ request }) => {
        const ids = new URL(request.url).searchParams.getAll('ids')
        asked.push(ids)
        const by: Record<string, ReturnType<typeof invoice>> = { 'line-a': invoice('inv-a', 'A-1', 'line-a'), 'line-b': invoice('inv-b', 'B-2', 'line-b') }
        return HttpResponse.json({ lines: ids.map((id) => ({ line_id: id, invoice: by[id] ?? null })) })
      }),
      http.get('*/api/v1/inventory/invoice-lines/:id/invoice', () => {
        single += 1
        return HttpResponse.json({}, { status: 500 })
      }),
    )
    render(INVENTORY.HOOK)

    expect(await screen.findByRole('link', { name: 'A-1, line 1' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'B-2, line 1' })).toBeInTheDocument()
    expect(asked).toHaveLength(1)
    expect([...asked[0]!].sort()).toEqual(['line-a', 'line-b'])
    expect(single).toBe(0)
  })

  it('reads the "Bought on" invoices again after a change on the page', async () => {
    const [lot] = inventoryMock.lots.filter((one) => one.item_id === INVENTORY.HOOK)
    lot!.invoice_line_id = 'line-a'
    let reads = 0
    server.use(
      http.get('*/api/v1/inventory/invoice-lines/invoices', ({ request }) => {
        reads += 1
        const ids = new URL(request.url).searchParams.getAll('ids')
        const invoice = { id: 'inv-a', number: 'A-1', invoice_date: '2026-11-20', currency: 'USD', minor_exponent: 2, lines: [{ id: 'line-a', position: 1, unit_cost: '0.0599' }] }
        return HttpResponse.json({ lines: ids.map((id) => ({ line_id: id, invoice })) })
      }),
    )
    const { user } = render(INVENTORY.HOOK)
    expect(await screen.findByRole('link', { name: 'A-1, line 1' })).toBeInTheDocument()
    const before = reads
    // The new lot holds no invoice line, so only the page's change reads the invoices again.
    const form = await receive(user)
    await user.click(within(form).getByRole('button', { name: 'Receive lot' }))
    await waitFor(() => expect(lotRows()).toHaveLength(3))
    await waitFor(() => expect(reads).toBeGreaterThan(before))
  })

  it('says "an invoice line" for a line that no invoice holds', async () => {
    const [lot] = inventoryMock.lots.filter((one) => one.item_id === INVENTORY.HOOK)
    lot!.invoice_line_id = 'line-gone'
    render(INVENTORY.HOOK)
    expect(await screen.findByText('an invoice line')).toBeInTheDocument()
  })
})

describe('ItemStock: costs below the minor unit (#9807)', () => {
  beforeEach(() => resetMockState())

  it("gives every digit of a lot's fractional unit cost", async () => {
    // The seeded hook lot cost 5.99 cents a unit.
    render(INVENTORY.HOOK)
    const table = await screen.findByRole('table', { name: 'Lots' })
    const shown = await within(table).findByText('$0.06')
    shown.focus()
    expect(await screen.findByRole('tooltip')).toHaveTextContent('Exactly $0.0599')
  })
})
